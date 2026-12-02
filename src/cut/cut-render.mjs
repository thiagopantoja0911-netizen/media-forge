// Server-side renderer for MediaForge Cortes. Three ffmpeg stages, low memory:
//   1. each clip -> normalized segment (H.264 + PCM), exact frame count
//   2. concat demuxer, stream copy
//   3. audio mix (clip audio + music/SFX/voice), video stream copy, MP4 faststart
// Renders run one at a time inside the web process; no Windows worker needed.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, writeFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { runFfmpeg, probeMedia, ffmpegAvailable } from "./cut-media-tools.mjs";
import { buildAss, imageOverlayGraph, FONTS_DIR } from "./cut-overlays.mjs";
import { resolveStates, piecewiseExpr } from "./cut-keyframes.mjs";
import {
  getMedia, getProject, mediaFilePath, newId, saveRender, getRender, listRenders,
  renderFilePath, rendersDir, httpError, projectDuration, ID
} from "./cut-store.mjs";

const SAMPLE_RATE = 48000;
// Shared hosting (CloudLinux LVE) caps threads per account; ffmpeg's automatic
// per-core decoder/filter threads then fail with "Invalid argument" (-22).
// Keep every stage single-threaded unless CUT_FFMPEG_THREADS says otherwise.
const threads = () => String(Math.max(1, Math.min(8, Number(process.env.CUT_FFMPEG_THREADS || 1))));
const IN = ["-threads", "1"]; // decoder threads, placed before each -i
const preset = () => (["ultrafast", "superfast", "veryfast", "faster", "fast", "medium"].includes(process.env.CUT_X264_PRESET) ? process.env.CUT_X264_PRESET : "veryfast");
const fmt = n => (Math.round(n * 1e6) / 1e6).toString();

export function clipFrames(clip, fps) {
  return Math.max(1, Math.round(((clip.out - clip.in) / (clip.speed || 1)) * fps));
}

function atempoChain(speed) {
  const parts = [];
  let s = speed;
  while (s > 2) { parts.push("atempo=2"); s /= 2; }
  while (s < 0.5) { parts.push("atempo=0.5"); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-6) parts.push("atempo=" + fmt(s));
  return parts;
}

export const COLOR_FILTERS = Object.freeze({
  vivid: "eq=saturation=1.35:contrast=1.06",
  warm: "colorbalance=rs=0.08:gs=0.02:bs=-0.08:rm=0.05:bm=-0.05,eq=saturation=1.08",
  cool: "colorbalance=rs=-0.06:bs=0.08:rm=-0.04:bm=0.06",
  bw: "hue=s=0,eq=contrast=1.12",
  vintage: "curves=preset=vintage,eq=saturation=0.85",
  cinema: "eq=contrast=1.12:saturation=0.9,colorbalance=rs=-0.04:bs=0.05:rh=0.06:bh=-0.05",
  fade: "eq=contrast=0.85:brightness=0.04:saturation=0.8"
});
const DIP_COLOR = { "dip-black": "black", "dip-white": "white" };

// Video filters for a clip's look and the transitions at its edges.
// nextTransition is the transition of the following clip (its dip starts here).
export function lookFilters({ clip, next, seconds }) {
  const f = [];
  if (clip.filter && COLOR_FILTERS[clip.filter]) f.push(COLOR_FILTERS[clip.filter]);
  if (clip.adjust) f.push("eq=brightness=" + fmt(clip.adjust.brightness) + ":contrast=" + fmt(clip.adjust.contrast) + ":saturation=" + fmt(clip.adjust.saturation));
  const tin = clip.transition, din = Math.min(clip.transitionDuration || 0.2, seconds / 2);
  if (DIP_COLOR[tin]) f.push("fade=t=in:st=0:d=" + fmt(din) + ":color=" + DIP_COLOR[tin]);
  if (tin === "flash") f.push("fade=t=in:st=0:d=" + fmt(din) + ":color=white");
  const tout = next?.transition, dout = Math.min(next?.transitionDuration || 0.2, seconds / 2);
  if (DIP_COLOR[tout]) f.push("fade=t=out:st=" + fmt(seconds - dout) + ":d=" + fmt(dout) + ":color=" + DIP_COLOR[tout]);
  return f;
}

// Virtual camera on a clip: zoom/pan/rotation keyframes, handheld shake and
// motion blur. Runs after the clip is fitted to W×H.
export function cameraFilters({ clip, W, H }) {
  const f = [];
  const cam = Array.isArray(clip.cam) && clip.cam.length ? resolveStates({ x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    clip.cam.map(k => ({ t: k.t, ease: k.ease, x: k.x, y: k.y, scale: k.zoom, rotation: k.rotation }))) : null;
  const shake = clip.shake || 0;
  if (cam || shake) {
    const rotates = cam && cam.some(s => s.rotation !== 0);
    // Rotating exposes corners: grow the zoom by cos|a| + sin|a|·max(W/H, H/W).
    const ratio = fmt(Math.max(W / H, H / W));
    const rot = rotates ? "(" + piecewiseExpr(cam, "rotation") + ")*PI/180" : null;
    const comp = rot ? "*(abs(cos(" + rot + "))+abs(sin(" + rot + "))*" + ratio + ")" : "";
    const z = "((" + (cam ? piecewiseExpr(cam, "scale") : "1") + ")" + comp + (shake ? "+" + fmt(shake * 0.06) : "") + ")";
    let base = 1;
    if (rotates) {
      // rotate needs a fixed-size input: enlarge once, rotate, then zoom relative to that.
      const maxR = Math.max(...cam.map(s => Math.abs(s.rotation))) * Math.PI / 180;
      base = Math.cos(maxR) + Math.sin(maxR) * Math.max(W / H, H / W);
      f.push("scale=" + (Math.ceil(W * base / 2) * 2) + ":" + (Math.ceil(H * base / 2) * 2) + ":flags=bicubic");
      f.push("rotate=a='" + rot + "':c=black");
    }
    f.push("scale=w='trunc(" + W + "*" + z + "/2)*2':h='trunc(" + H + "*" + z + "/2)*2':eval=frame:flags=bicubic");
    const px = cam ? "(" + piecewiseExpr(cam, "x") + ")*" + W : "0";
    const py = cam ? "(" + piecewiseExpr(cam, "y") + ")*" + H : "0";
    const sx = shake ? "+" + fmt(shake * 0.022 * W) + "*(sin(t*21)+0.6*sin(t*37+1.3))" : "";
    const sy = shake ? "+" + fmt(shake * 0.022 * H * 0.56) + "*(sin(t*19+0.7)+0.6*sin(t*33))" : "";
    f.push("crop=" + W + ":" + H + ":x='clip((iw-" + W + ")/2+" + px + sx + ",0,iw-" + W + ")':y='clip((ih-" + H + ")/2+" + py + sy + ",0,ih-" + H + ")'");
  }
  if (clip.motionBlur) f.push("tmix=frames=3:weights='1 2 1'");
  return f;
}

// Pure: ffmpeg args for one clip segment. Exported for tests.
export function segmentArgs({ clip, media, project, output, next }) {
  const fps = project.fps, W = project.width, H = project.height;
  const speed = clip.speed || 1;
  const frames = clipFrames(clip, fps);
  const seconds = frames / fps;
  const samples = Math.round(seconds * SAMPLE_RATE);
  const srcSeconds = seconds * speed;
  const args = ["-y", "-v", "error"];
  if (media.kind === "image") {
    args.push(...IN, "-loop", "1", "-framerate", String(fps), "-t", fmt(seconds + 1 / fps), "-i", mediaFilePath(media));
  } else {
    args.push(...IN, "-ss", fmt(clip.in), "-t", fmt(srcSeconds + 2 / fps), "-i", mediaFilePath(media));
  }
  const useClipAudio = media.kind === "video" && media.hasAudio && !project.clipAudio.muted
    && (clip.volume ?? 1) * project.clipAudio.volume > 0;
  if (!useClipAudio) args.push(...IN, "-f", "lavfi", "-t", fmt(seconds + 0.1), "-i", "anullsrc=r=" + SAMPLE_RATE + ":cl=stereo");
  const fit = project.fit === "contain"
    ? "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease:flags=bicubic,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2:color=black"
    : "scale=" + W + ":" + H + ":force_original_aspect_ratio=increase:flags=bicubic,crop=" + W + ":" + H;
  const v = ["[0:v]setpts=(PTS-STARTPTS)/" + fmt(speed), fit, "fps=" + fps, "setsar=1", "format=yuv420p",
    "trim=end_frame=" + frames, "setpts=PTS-STARTPTS", ...cameraFilters({ clip, W, H }), "format=yuv420p", ...lookFilters({ clip, next, seconds })].join(",") + "[v]";
  const aSrc = useClipAudio ? "[0:a]" : "[1:a]";
  const a = [aSrc + "asetpts=PTS-STARTPTS",
    ...(useClipAudio ? atempoChain(speed) : []),
    "aresample=" + SAMPLE_RATE, "aformat=sample_fmts=fltp:channel_layouts=stereo",
    ...(useClipAudio ? ["volume=" + fmt((clip.volume ?? 1) * project.clipAudio.volume)] : []),
    "apad", "atrim=end_sample=" + samples, "asetpts=PTS-STARTPTS[a]"].join(",");
  args.push("-filter_complex", v + ";" + a, "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", preset(), "-crf", "19", "-pix_fmt", "yuv420p", "-profile:v", "high",
    "-x264-params", "threads=" + threads() + ":lookahead-threads=1",
    "-g", String(fps * 2), "-r", String(fps), "-frames:v", String(frames), "-threads", threads(),
    "-c:a", "pcm_s16le", "-ar", String(SAMPLE_RATE), "-ac", "2", output);
  return { args, frames, seconds };
}

// Pure: ffmpeg args for the final mix. tracks carry their media records.
// Shared hosting caps threads per account and ffmpeg 7 spends threads per
// input, so one ffmpeg call never opens more than CUT_MAX_INPUTS files; extra
// audio tracks and image layers are applied in earlier passes.
export const maxInputs = () => Math.max(3, Math.min(16, Number(process.env.CUT_MAX_INPUTS || 6)));

function trackInputs(args, chains, labels, tracks, firstIndex) {
  tracks.forEach((t, i) => {
    const len = t.out - t.in;
    args.push(...IN, "-ss", fmt(t.in), "-t", fmt(len + 0.05), "-i", mediaFilePath(t.media));
    const f = ["[" + (firstIndex + i) + ":a]asetpts=PTS-STARTPTS", "aresample=" + SAMPLE_RATE,
      "aformat=sample_fmts=fltp:channel_layouts=stereo", "atrim=duration=" + fmt(len)];
    if (t.fadeIn > 0) f.push("afade=t=in:st=0:d=" + fmt(Math.min(t.fadeIn, len)));
    if (t.fadeOut > 0) f.push("afade=t=out:st=" + fmt(Math.max(0, len - t.fadeOut)) + ":d=" + fmt(Math.min(t.fadeOut, len)));
    f.push("volume=" + fmt(t.volume));
    const ms = Math.round(t.start * 1000);
    if (ms > 0) f.push("adelay=delays=" + ms + ":all=1");
    chains.push(f.join(",") + "[t" + i + "]");
    labels.push("[t" + i + "]");
  });
}

// Intermediate pass: mixes some tracks into the input's audio (float PCM, no limiter), video copied.
export function audioPassArgs({ input, tracks, duration, output }) {
  const args = ["-y", "-v", "error", ...IN, "-i", input];
  const chains = [], labels = ["[0:a]"];
  trackInputs(args, chains, labels, tracks, 1);
  chains.push(labels.join("") + "amix=inputs=" + labels.length + ":duration=first:dropout_transition=0:normalize=0,apad,atrim=end_sample=" + Math.round(duration * SAMPLE_RATE) + "[aout]");
  args.push("-filter_complex", chains.join(";"), "-map", "0:v", "-map", "[aout]", "-c:v", "copy", "-c:a", "pcm_f32le", "-threads", threads(), output);
  return args;
}

// Intermediate pass: draws some image layers, audio copied, near-lossless video.
export function imagePassArgs({ input, images, project, duration, output }) {
  const args = ["-y", "-v", "error", ...IN, "-i", input];
  const imgs = images.map((img, k) => {
    args.push(...IN, "-loop", "1", "-framerate", String(project.fps), "-t", fmt(duration + 0.1), "-i", mediaFilePath(img.media));
    return { o: img.o, inputIndex: 1 + k };
  });
  const g = imageOverlayGraph({ project, images: imgs, inLabel: "[0:v]" });
  g.chains.push(g.out + "format=yuv420p,trim=end_frame=" + Math.round(duration * project.fps) + "[vout]");
  args.push("-filter_complex", g.chains.join(";"), "-map", "[vout]", "-map", "0:a", "-c:v", "libx264", "-preset", preset(), "-crf", "14",
    "-pix_fmt", "yuv420p", "-x264-params", "threads=" + threads() + ":lookahead-threads=1", "-r", String(project.fps), "-c:a", "copy", "-threads", threads(), output);
  return args;
}

// Splits the work so that every ffmpeg call stays within maxInputs().
export function planFinalPasses(tracks, images, limit = maxInputs()) {
  const passes = [];
  let t = [...tracks], im = [...images];
  if (1 + t.length + im.length > limit) {
    while (t.length) { passes.push({ kind: "audio", tracks: t.slice(0, limit - 1) }); t = t.slice(limit - 1); }
    while (1 + im.length > limit) { passes.push({ kind: "images", images: im.slice(0, limit - 1) }); im = im.slice(limit - 1); }
  }
  return { passes, finalTracks: t, finalImages: im };
}

export function finalArgs({ joined, tracks, project, duration, output, images = [], assPath = null }) {
  const args = ["-y", "-v", "error", ...IN, "-i", joined];
  const chains = [];
  const labels = ["[0:a]"];
  trackInputs(args, chains, labels, tracks, 1);
  const samples = Math.round(duration * SAMPLE_RATE);
  const mix = tracks.length
    ? labels.join("") + "amix=inputs=" + labels.length + ":duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95:level=disabled,"
    : "[0:a]";
  chains.push(mix + "apad,atrim=end_sample=" + samples + ",asetpts=PTS-STARTPTS[aout]");
  // Visual layers: re-encode video only when there is something to draw.
  let videoMap = "0:v", videoCodec = ["-c:v", "copy"];
  if (images.length || assPath) {
    const first = tracks.length + 1;
    const imgs = images.map((img, k) => {
      args.push(...IN, "-loop", "1", "-framerate", String(project.fps), "-t", fmt(duration + 0.1), "-i", mediaFilePath(img.media));
      return { o: img.o, inputIndex: first + k };
    });
    const g = imageOverlayGraph({ project, images: imgs, inLabel: "[0:v]" });
    chains.push(...g.chains);
    let label = g.out;
    if (assPath) {
      const esc = p => p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/,/g, "\\,");
      chains.push((label === "[0:v]" ? "[0:v]" : label) + "ass=filename=" + esc(assPath) + ":fontsdir=" + esc(FONTS_DIR) + "[vtxt]");
      label = "[vtxt]";
    }
    chains.push(label + "format=yuv420p,trim=end_frame=" + Math.round(duration * project.fps) + "[vout]");
    videoMap = "[vout]";
    videoCodec = ["-c:v", "libx264", "-preset", preset(), "-crf", "19", "-pix_fmt", "yuv420p", "-profile:v", "high",
      "-x264-params", "threads=" + threads() + ":lookahead-threads=1", "-r", String(project.fps)];
  }
  args.push("-filter_complex", chains.join(";"), "-map", videoMap, "-map", "[aout]",
    ...videoCodec, "-c:a", "aac", "-b:a", "192k", "-ar", String(SAMPLE_RATE), "-ac", "2",
    "-movflags", "+faststart", "-threads", threads(), output);
  return args;
}

/* ---------------- queue ---------------- */

const active = new Map(); // renderId -> AbortController
let chain = Promise.resolve();

export async function requestRender(projectId, { requestedBy = "editor" } = {}) {
  if (!ffmpegAvailable()) throw httpError(503, "ffmpeg não está disponível no servidor.", "FFMPEG_MISSING");
  const project = await getProject(projectId);
  if (!project.clips.length) throw httpError(422, "Timeline vazia: adicione pelo menos um clipe de vídeo.", "EMPTY_TIMELINE");
  const record = {
    id: newId(), projectId: project.id, projectRevision: project.revision, title: project.title,
    status: "queued", progress: 0, stage: "Na fila", requestedBy,
    expectedDuration: projectDuration(project), snapshot: project,
    createdAt: new Date().toISOString()
  };
  await saveRender(record);
  enqueue(record.id);
  return publicRender(record);
}

function enqueue(id) {
  chain = chain.then(() => processRender(id)).catch(error => console.error("[cut-render]", error?.stack || error));
}

export async function cancelRender(id) {
  const r = await getRender(id);
  if (r.status === "queued") {
    r.status = "canceled"; r.stage = "Cancelado"; r.finishedAt = new Date().toISOString();
    await saveRender(r);
  } else if (r.status === "processing") {
    active.get(id)?.abort();
  }
  return publicRender(await getRender(id));
}

export async function recoverRenders() {
  for (const r of await listRenders({ limit: 500 })) {
    if (r.status === "processing") {
      r.status = "failed"; r.stage = "Interrompido";
      r.error = "O servidor reiniciou durante o render. Clique em renderizar de novo.";
      r.finishedAt = new Date().toISOString();
      await saveRender(r);
    } else if (r.status === "queued") enqueue(r.id);
  }
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function processRender(id) {
  let record = await getRender(id);
  if (record.status !== "queued") return;
  const controller = new AbortController();
  active.set(id, controller);
  const work = join(rendersDir(), "work-" + id);
  const update = async patch => { record = { ...record, ...patch }; await saveRender(record); };
  let lastSave = 0;
  const progress = async (value, stage, force) => {
    const now = Date.now();
    record.progress = Math.max(record.progress || 0, Math.min(99, Math.round(value)));
    if (stage) record.stage = stage;
    if (force || now - lastSave > 1200) { lastSave = now; await saveRender(record); }
  };
  try {
    const project = record.snapshot;
    await update({ status: "processing", startedAt: new Date().toISOString(), stage: "Preparando", progress: 1 });
    await mkdir(work, { recursive: true });
    const total = projectDuration(project) || 1;
    let done = 0;
    const segments = [];
    for (const [i, clip] of project.clips.entries()) {
      const media = await getMedia(clip.mediaId);
      const output = join(work, "seg-" + String(i).padStart(4, "0") + ".mkv");
      const { args, seconds } = segmentArgs({ clip, media, project, output, next: project.clips[i + 1] });
      const label = "Clipe " + (i + 1) + "/" + project.clips.length;
      await progress(2 + (done / total) * 83, label, true);
      await runFfmpeg(args, { signal: controller.signal, onTime: t => { progress(2 + ((done + Math.min(t, seconds)) / total) * 83, label); } });
      done += seconds;
      segments.push(output);
    }
    await progress(86, "Juntando cortes", true);
    const list = join(work, "list.txt");
    await writeFile(list, segments.map(s => "file '" + s.replace(/'/g, "'\\''") + "'").join("\n") + "\n");
    const joined = join(work, "joined.mkv");
    await runFfmpeg(["-y", "-v", "error", ...IN, "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", joined], { signal: controller.signal });
    const exactDuration = project.clips.reduce((s, c) => s + clipFrames(c, project.fps), 0) / project.fps;
    const tracks = [];
    for (const t of project.tracks) if (t.start < exactDuration) tracks.push({ ...t, media: await getMedia(t.mediaId) });
    const overlays = (project.overlays || []).filter(o => o.start < exactDuration);
    const images = [];
    for (const o of overlays) if (o.type === "image") images.push({ o, media: await getMedia(o.mediaId) });
    let assPath = null;
    if (overlays.some(o => o.type === "text" || o.type === "caption")) {
      assPath = join(work, "text.ass");
      await writeFile(assPath, buildAss(project, overlays));
    }
    await progress(90, overlays.length ? "Aplicando " + overlays.length + " camada(s) e áudio" : tracks.length ? "Mixando " + tracks.length + " faixa(s) de áudio" : "Finalizando áudio", true);
    const tmpOut = join(work, "final.mp4");
    const plan = planFinalPasses(tracks, images);
    let current = joined;
    for (const [k, pass] of plan.passes.entries()) {
      const out = join(work, "pass-" + k + ".mkv");
      await progress(90 + k, pass.kind === "audio" ? "Mixando áudio (" + (k + 1) + "/" + plan.passes.length + ")" : "Aplicando imagens (" + (k + 1) + "/" + plan.passes.length + ")", true);
      await runFfmpeg(pass.kind === "audio"
        ? audioPassArgs({ input: current, tracks: pass.tracks, duration: exactDuration, output: out })
        : imagePassArgs({ input: current, images: pass.images, project, duration: exactDuration, output: out }), { signal: controller.signal });
      current = out;
    }
    await runFfmpeg(finalArgs({ joined: current, tracks: plan.finalTracks, project, duration: exactDuration, output: tmpOut, images: plan.finalImages, assPath }),
      { signal: controller.signal, onTime: t => { progress(90 + Math.min(1, t / exactDuration) * 8, null); } });
    const info = await probeMedia(tmpOut);
    if (!info.hasVideo || !info.hasAudio) throw Object.assign(new Error("Arquivo final sem vídeo ou sem áudio."), { code: "QA_FAILED" });
    if (Math.abs(info.duration - exactDuration) > 0.25) throw Object.assign(new Error("Duração final " + info.duration.toFixed(2) + " s diferente da esperada " + exactDuration.toFixed(2) + " s."), { code: "QA_FAILED" });
    await rename(tmpOut, renderFilePath(id));
    const st = await stat(renderFilePath(id));
    await update({
      status: "completed", progress: 100, stage: "Pronto", finishedAt: new Date().toISOString(),
      output: { size: st.size, sha256: await sha256File(renderFilePath(id)), duration: Math.round(info.duration * 1000) / 1000,
        width: info.width, height: info.height, fps: project.fps }
    });
  } catch (error) {
    const canceled = controller.signal.aborted || error.code === "CANCELED";
    await update({
      status: canceled ? "canceled" : "failed", stage: canceled ? "Cancelado" : "Falhou",
      error: canceled ? null : String(error.message || error).slice(0, 1200), finishedAt: new Date().toISOString()
    });
  } finally {
    active.delete(id);
    await rm(work, { recursive: true, force: true }).catch(() => {});
    await pruneOldRenders().catch(() => {});
  }
}

async function pruneOldRenders() {
  const keep = Math.max(3, Number(process.env.CUT_KEEP_RENDERS || 30));
  const done = (await listRenders({ limit: 1000 })).filter(r => ["completed", "failed", "canceled"].includes(r.status));
  for (const r of done.slice(keep)) {
    await rm(renderFilePath(r.id), { force: true });
    await rm(join(rendersDir(), r.id + ".json"), { force: true });
  }
}

/* ---------------- public view + signed downloads ---------------- */

export function publicRender(r) {
  const { snapshot, ...rest } = r;
  return { ...rest, clipCount: snapshot?.clips?.length ?? null, trackCount: snapshot?.tracks?.length ?? null };
}

const linkKey = randomBytes(32);
const LINK_LIFE = 30 * 60 * 1000;
const sign = (id, exp) => createHmac("sha256", linkKey).update("cut:" + id + ":" + exp).digest("hex");
export function publicBaseUrl() {
  return String(process.env.MEDIAFORGE_PUBLIC_URL || process.env.MEDIAFORGE_OAUTH_ISSUER || "https://unificmedia.salevo.site").replace(/\/+$/, "");
}
export function signedRenderUrl(id) {
  const exp = Date.now() + LINK_LIFE;
  return { url: publicBaseUrl() + "/v1/cut-download/" + id + "?expires=" + exp + "&signature=" + sign(id, exp), expiresAt: new Date(exp).toISOString() };
}
export function verifyRenderSignature(id, expires, signature) {
  if (!ID.test(id) || !/^\d{13}$/.test(expires || "") || !/^[a-f0-9]{64}$/.test(signature || "")) return false;
  const exp = Number(expires);
  if (exp < Date.now() || exp > Date.now() + LINK_LIFE) return false;
  const a = Buffer.from(sign(id, exp), "hex"), b = Buffer.from(signature, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
