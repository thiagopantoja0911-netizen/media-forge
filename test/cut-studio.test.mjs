import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = await mkdtemp(join(tmpdir(), "mf-cut-"));
process.env.CUT_DATA_DIR = join(root, "cut");
process.env.MEDIAFORGE_PUBLIC_URL = "http://127.0.0.1:8787";

const S = await import("../src/cut/cut-store.mjs");
const R = await import("../src/cut/cut-render.mjs");
const T = await import("../src/cut/cut-media-tools.mjs");
const M = await import("../src/cut/cut-mcp.mjs");
const H = await import("../src/cut/cut-http.mjs");
const O = await import("../src/cut/cut-overlays.mjs");
const K = await import("../src/cut/cut-keyframes.mjs");
const C = await import("../src/cut/cut-captions.mjs");

const hasFfmpeg = T.ffmpegAvailable();
const ffmpeg = () => T.mediaBinaries().ffmpegPath;

function synth(path, args) {
  const r = spawnSync(ffmpeg(), ["-v", "error", "-y", ...args, path]);
  assert.equal(r.status, 0, String(r.stderr));
}
async function upload(path, name, projectId) {
  const bytes = await readFile(path);
  const s = await S.startUpload({ filename: name, totalBytes: bytes.length, projectId });
  for (let o = 0; o < bytes.length; o += 100_000) await S.appendUploadChunk(s.uploadId, o, bytes.subarray(o, o + 100_000));
  return S.finishUpload(s.uploadId);
}
async function waitRender(id) {
  for (let i = 0; i < 240; i++) {
    const r = await S.getRender(id);
    if (!["queued", "processing"].includes(r.status)) return r;
    await new Promise(res => setTimeout(res, 250));
  }
  throw new Error("render timeout");
}
const fakeMedia = { video: { id: "a".repeat(32), kind: "video", duration: 5, hasVideo: true, hasAudio: true },
  audio: { id: "b".repeat(32), kind: "audio", duration: 3, hasVideo: false, hasAudio: true } };
const lookup = async id => Object.values(fakeMedia).find(m => m.id === id) ?? (() => { throw S.httpError(404, "x", "MEDIA_NOT_FOUND"); })();

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("normalize: clamps out to media duration and validates lanes", async () => {
  const base = S.makeCutProject({ title: "t" });
  const p = await S.normalizeCutProject({ ...base, clips: [{ mediaId: fakeMedia.video.id, in: 1, out: 99 }], tracks: [{ mediaId: fakeMedia.audio.id, start: 2, role: "music" }] }, lookup);
  assert.equal(p.clips[0].out, 5);
  assert.equal(p.tracks[0].out, 3);
  assert.equal(p.tracks[0].volume, 0.5);
  await assert.rejects(S.normalizeCutProject({ ...base, clips: [{ mediaId: fakeMedia.audio.id }] }, lookup), /trilha de vídeo/);
  await assert.rejects(S.normalizeCutProject({ ...base, clips: [{ mediaId: fakeMedia.video.id, in: 2, out: 2.01 }] }, lookup), e => e.code === "CLIP_TOO_SHORT");
  await assert.rejects(S.normalizeCutProject({ ...base, aspectRatio: "2:1", clips: [] }, lookup), e => e.code === "INVALID_FORMAT");
});

test("segment args: exact frame count, cover crop and speed", () => {
  const project = { ...S.makeCutProject({}), clipAudio: { volume: 1, muted: false } };
  const { args, frames } = R.segmentArgs({ clip: { in: 1, out: 2.5, speed: 1.5 }, media: { ...fakeMedia.video, ext: "mp4" }, project, output: "/tmp/x.mkv" });
  assert.equal(frames, 30);
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.match(graph, /crop=1080:1920/);
  assert.match(graph, /trim=end_frame=30/);
  assert.match(graph, /atempo=1\.5/);
  assert.equal(args[args.indexOf("-frames:v") + 1], "30");
  // shared hosting: decoder threads pinned before every input
  args.forEach((v, i) => { if (v === "-i") assert.ok(args.slice(0, i).lastIndexOf("-threads") > args.slice(0, i).lastIndexOf("-i")); });
  assert.match(args[args.indexOf("-x264-params") + 1], /threads=1/);
});

test("final args: delays and mixes tracks without normalization", () => {
  const project = S.makeCutProject({});
  const args = R.finalArgs({ joined: "/tmp/j.mkv", project, duration: 4, output: "/tmp/o.mp4",
    tracks: [{ media: { ...fakeMedia.audio, ext: "wav" }, start: 1.25, in: 0, out: 1, volume: 0.8, fadeIn: 0, fadeOut: 0.2 }] });
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.match(graph, /adelay=delays=1250:all=1/);
  assert.match(graph, /amix=inputs=2:duration=first:dropout_transition=0:normalize=0/);
  assert.match(graph, /atrim=end_sample=192000/);
  assert.ok(args.includes("copy"));
});

test("overlays: text sanitized, image must be an image, fonts sized by libass box", async () => {
  const base = S.makeCutProject({});
  const img = { id: "d".repeat(32), kind: "image", duration: null, hasVideo: true, hasAudio: false };
  const look = async id => id === img.id ? img : lookup(id);
  const p = await S.normalizeCutProject({ ...base, clips: [], overlays: [
    { type: "text", text: "Oi {\\b1}\nmundo", start: 1, end: 3, font: "poppins", size: 0.05, animIn: "pop", animOut: "slide-up" },
    { type: "image", mediaId: img.id, start: 0, end: 2, width: 0.3, animIn: "typewriter" }] }, look);
  assert.equal(p.overlays[0].text, "Oi b1\nmundo");
  assert.equal(p.overlays[1].animIn, "typewriter"); // ignored for images at render time, kept valid
  await assert.rejects(S.normalizeCutProject({ ...base, clips: [], overlays: [{ type: "image", mediaId: fakeMedia.audio.id, start: 0, end: 1 }] }, look), e => e.code === "OVERLAY_NOT_IMAGE");
  const ass = O.buildAss({ width: 1080, height: 1920 }, p.overlays);
  assert.match(ass, /PlayResY: 1920/);
  assert.match(ass, /\\fnPoppins\\b1\\fs169/); // 0.05*1920*1.762
  assert.match(ass, /\\fscx30\\fscy30/);
  assert.match(ass, /\\move\(540,384,540,288/);
  assert.match(ass, /Oi b1\\Nmundo/);
  const dip = R.lookFilters({ clip: { filter: "bw", transition: "flash", transitionDuration: 0.2 }, next: { transition: "dip-black", transitionDuration: 0.3 }, seconds: 2 });
  assert.deepEqual(dip, [R.COLOR_FILTERS.bw, "fade=t=in:st=0:d=0.2:color=white", "fade=t=out:st=1.7:d=0.3:color=black"]);
});

test("text wraps inside 80% of the frame and the elegant font is calibrated", () => {
  assert.ok(S.FONTS.dmserif && S.FONTS.dmserif.k > 1);
  const ov = { type: "text", text: "Panqueca\nde banana", start: 0, end: 2, x: 0.5, y: 0.5, font: "dmserif", size: 0.04, color: "#ffffff", stroke: "#000000", strokeWidth: 0, shadow: true, box: false, boxColor: "#000000", uppercase: false, align: "center", glowSize: 0, glowColor: "#ffffff", opacity: 1, animIn: "none", animOut: "none" };
  const ass = O.buildAss({ width: 1080, height: 1920, fps: 30 }, [ov]);
  assert.match(ass, /Dialogue: \d+,[^,]+,[^,]+,Txt,,108,108,0,,/);
  assert.match(ass, /DM Serif Display/); assert.match(ass, /Panqueca\\Nde banana/);
});

test("keyframes: inheritance, easing and ffmpeg expressions", () => {
  const st = K.resolveStates({ x: 0.5, y: 0.5, scale: 1, rotation: 0, opacity: 1 }, [{ t: 1, x: 0.2, ease: "linear" }, { t: 2, scale: 2, ease: "linear" }]);
  assert.equal(st.length, 3);
  assert.deepEqual(K.sampleStates(st, 0.5), { t: 0.5, x: 0.35, y: 0.5, scale: 1, rotation: 0, opacity: 1 });
  assert.equal(K.sampleStates(st, 1.5).scale, 1.5);
  assert.equal(K.sampleStates(st, 9).x, 0.2);
  const e = K.piecewiseExpr(st, "x", 10);
  assert.match(e, /^if\(lt\(t,10\),0\.5,/);
  assert.ok(e.includes("lt(t,11)"));
  assert.equal(Math.round(K.easeValue("inout", 0.5) * 100), 50);
});

test("camera filters: zoom/pan keyframes, rotation without black corners, shake and blur", () => {
  const f = R.cameraFilters({ W: 1080, H: 1920, clip: { cam: [{ t: 0, zoom: 1, x: 0, y: 0, rotation: 0, ease: "inout" }, { t: 1, zoom: 1.3, x: 0.1, y: 0, rotation: 5, ease: "inout" }], shake: 0.5, motionBlur: true } });
  assert.match(f[0], /^scale=\d+:\d+:flags=bicubic$/); // enlarge before rotate
  assert.match(f[1], /^rotate=/);
  assert.match(f[2], /eval=frame/);
  assert.match(f[3], /^crop=1080:1920:x='clip\(/);
  assert.equal(f[4], "tmix=frames=3:weights='1 2 1'");
  assert.deepEqual(R.cameraFilters({ W: 1080, H: 1920, clip: {} }), []);
});

test("captions: chunking, word spreading and speech mix", () => {
  const words = [{ w: "um", s: 0, e: 0.3 }, { w: "dois", s: 0.3, e: 0.6 }, { w: "tres", s: 0.6, e: 0.9 }, { w: "quatro", s: 2, e: 2.4 }];
  const ch = O.captionChunks({ words, group: 2 });
  assert.equal(ch.length, 3); // group size 2, then a pause starts a new chunk
  assert.equal(ch[1].words[0].w, "tres");
  const ass = O.buildAss({ width: 1080, height: 1920 }, [{ type: "caption", words, group: 3, mode: "pop", x: 0.5, y: 0.7, opacity: 1, font: "anton",
    size: 0.05, color: "#ffffff", highlight: "#ffcc00", stroke: "#000000", strokeWidth: 0.05, shadow: true, uppercase: true, glowSize: 0.3, glowColor: "#ffcc00" }]);
  assert.match(ass, /\{\\c&H0000CCFF&\\fscx125\\fscy125/);
  assert.match(ass, /UM DOIS TRES/);
  const sp = C.spreadWords("[música] Olá, tudo bem?", 1, 2);
  assert.deepEqual(sp.map(w => w.w), ["Olá,", "tudo", "bem?"]);
  assert.equal(sp[0].s, 1); assert.equal(sp[2].e, 2);
  const project = { ...S.makeCutProject({}), clips: [{ mediaId: "a".repeat(32), in: 1, out: 3, speed: 2 }, { mediaId: "b".repeat(32), in: 0, out: 1 }], tracks: [{ mediaId: "b".repeat(32), role: "voice", start: 0.5, in: 0, out: 1 }] };
  const plan = C.speechSteps(project, new Map([["a".repeat(32), { ...fakeMedia.video, ext: "mp4" }], ["b".repeat(32), { ...fakeMedia.audio, ext: "mp3" }]]), "/tmp/w");
  assert.equal(plan.steps.length, 2); // one ffmpeg per clip, one input each
  for (const st of plan.steps) assert.equal(st.filter(x => x === "-i").length, 1);
  assert.match(plan.steps[0].join(" "), /atempo=2/);
  assert.match(plan.steps[1].join(" "), /anullsrc/); // audio media can't be a video clip: silence
  assert.equal(plan.voices.length, 1);
  assert.equal(plan.duration, 2);
});

test("final render passes keep every ffmpeg call under the input budget", () => {
  const tracks = Array.from({ length: 9 }, (_, i) => ({ i })), images = Array.from({ length: 7 }, (_, i) => ({ i }));
  const plan = R.planFinalPasses(tracks, images, 6);
  for (const p of plan.passes) assert.ok(1 + (p.tracks?.length || 0) + (p.images?.length || 0) <= 6);
  assert.ok(1 + plan.finalTracks.length + plan.finalImages.length <= 6);
  assert.equal(plan.passes.filter(p => p.kind === "audio").reduce((n, p) => n + p.tracks.length, 0) + plan.finalTracks.length, 9);
  assert.equal(plan.passes.filter(p => p.kind === "images").reduce((n, p) => n + p.images.length, 0) + plan.finalImages.length, 7);
  assert.deepEqual(R.planFinalPasses([1, 2], [3], 6).passes, []);
});

test("MCP catalog exposes cut tools with object schemas", () => {
  assert.equal(M.CUT_MCP_TOOLS.length, 15);
  for (const t of M.CUT_MCP_TOOLS) assert.equal(t.inputSchema.type, "object");
  assert.ok(M.CUT_MCP_READ_TOOLS.has("cut_get_render"));
  assert.ok(!M.CUT_MCP_READ_TOOLS.has("cut_render"));
});

test("signed download links reject tampering and expiry", () => {
  const id = "c".repeat(32);
  const { url } = R.signedRenderUrl(id);
  const u = new URL(url);
  assert.ok(R.verifyRenderSignature(id, u.searchParams.get("expires"), u.searchParams.get("signature")));
  assert.ok(!R.verifyRenderSignature(id, u.searchParams.get("expires"), "0".repeat(64)));
  assert.ok(!R.verifyRenderSignature(id, String(Date.now() - 1000), u.searchParams.get("signature")));
});

test("HTTP: editor API requires admin session", async () => {
  let status = 0;
  const response = { headersSent: false, writeHead(s) { status = s; this.headersSent = true; }, end() {} };
  const handled = await H.handleCutStudioHttp({ request: { method: "GET", headers: {} }, response,
    url: new URL("http://x/api/cut/media"), isAdminSession: async () => false });
  assert.equal(handled, true);
  assert.equal(status, 401);
});

test("uploads reject out-of-order chunks and unsupported formats", async () => {
  await assert.rejects(S.startUpload({ filename: "x.exe", totalBytes: 100 }), e => e.code === "UNSUPPORTED_FORMAT");
  const s = await S.startUpload({ filename: "a.mp3", totalBytes: 100 });
  await assert.rejects(S.appendUploadChunk(s.uploadId, 50, Buffer.alloc(10)), e => e.code === "OFFSET_MISMATCH" && e.expectedOffset === 0);
  await S.discardUpload(s.uploadId);
});

test("media belongs to its project; deleting a project removes its media", { skip: !hasFfmpeg && "ffmpeg indisponível", timeout: 60_000 }, async () => {
  const f = join(root, "own.wav");
  synth(f, ["-f", "lavfi", "-i", "sine=f=900:d=0.4"]);
  const p1 = await S.createProject({ title: "P1" }), p2 = await S.createProject({ title: "P2" });
  await assert.rejects(S.startUpload({ filename: "a.wav", totalBytes: 100, projectId: "f".repeat(32) }), e => e.status === 404);
  const m1 = await upload(f, "own1.wav", p1.id), m2 = await upload(f, "own2.wav", p2.id), legacy = await upload(f, "old.wav");
  assert.equal(m1.projectId, p1.id);
  const ids = async pid => (await S.listMedia({ projectId: pid })).map(m => m.id);
  assert.ok((await ids(p1.id)).includes(m1.id)); assert.ok(!(await ids(p1.id)).includes(m2.id)); assert.ok(!(await ids(p1.id)).includes(legacy.id));
  assert.ok((await ids("none")).includes(legacy.id));
  await S.updateProject(p2.id, { tracks: [{ mediaId: legacy.id, role: "sfx", start: 0, in: 0, out: 0.3 }] }, undefined);
  assert.ok((await S.assignLegacyMedia()) >= 1);
  assert.equal((await S.getMedia(legacy.id)).projectId, p2.id);
  const r = await S.deleteProject(p1.id);
  assert.equal(r.removedMedia, 1);
  await assert.rejects(S.getMedia(m1.id), e => e.status === 404);
  assert.ok(await S.getMedia(m2.id));
});

test("end to end: upload, edit via MCP, render on server", { skip: !hasFfmpeg && "ffmpeg indisponível" , timeout: 120_000 }, async () => {
  const v1 = join(root, "v1.mp4"), v2 = join(root, "v2.mov"), sfx = join(root, "hit.wav"), img = join(root, "card.png");
  synth(v1, ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]);
  synth(v2, ["-f", "lavfi", "-i", "testsrc=s=360x640:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]); // no audio
  synth(sfx, ["-f", "lavfi", "-i", "sine=f=1200:d=0.3"]);
  synth(img, ["-f", "lavfi", "-i", "color=c=orange:s=200x200", "-frames:v", "1"]);
  const a = await upload(v1, "v1.mp4"), b = await upload(v2, "v2.mov"), c = await upload(sfx, "hit.wav"), d = await upload(img, "card.png");
  assert.equal(a.kind, "video"); assert.equal(a.hasAudio, true);
  assert.equal(b.hasAudio, false); assert.equal(c.kind, "audio"); assert.equal(d.kind, "image");
  assert.ok(a.thumbnail);

  const created = await M.executeCutMcp("cut_create_project", { title: "e2e", aspect_ratio: "9:16", fps: 30,
    clips: [{ media_id: a.id, in: 0.2, out: 1.0, filter: "vivid" }, { media_id: b.id, in: 0, out: 1.0, speed: 2, transition: "dip-white", transition_duration: 0.1, adjust: { brightness: 0.1, contrast: 1.2, saturation: 0.5 } }, { media_id: d.id, out: 0.5, cam: [{ t: 0, zoom: 1 }, { t: 0.5, zoom: 1.4, rotation: 6 }] }, { media_id: a.id, in: 2, out: 2.6, shake: 0.4, motion_blur: true }],
    tracks: [{ media_id: c.id, role: "sfx", start: 0.8 }, { media_id: a.id, role: "music", start: 0, volume: 0.3, fade_out: 0.5 }],
    overlays: [{ type: "text", text: "Título", start: 0, end: 1.5, font: "anton", size: 0.07, anim_in: "pop", anim_out: "fade" },
      { type: "text", text: "passo 1", start: 1, end: 2.2, box: true, box_color: "#F5B83D", anim_in: "typewriter", anim_out: "slide-up" },
      { type: "image", media_id: d.id, start: 0.5, end: 2, x: 0.8, y: 0.3, width: 0.2, kf: [{ t: 0, scale: 0.5 }, { t: 1, scale: 1.5, rotation: 90, x: 0.2 }] },
      { type: "caption", words: [{ w: "olá", s: 0.1, e: 0.4 }, { w: "mundo", s: 0.4, e: 0.9 }], mode: "karaoke", glow_size: 0.4 },
      { type: "text", text: "kf", start: 0, end: 2, glow_size: 0.5, kf: [{ t: 0, x: 0.2, rotation: -20 }, { t: 2, x: 0.8, rotation: 20, scale: 1.5 }] }] });
  assert.equal(created.project.overlays.length, 5);
  const pid = created.project.projectId;
  assert.equal(created.project.durationSeconds, 2.4);
  const rendered = await M.executeCutMcp("cut_render", { project_id: pid, confirm_render: true });
  const done = await waitRender(rendered.renderId);
  assert.equal(done.status, "completed", done.error);
  // 24 + 15 + 15 + 18 frames at 30 fps
  assert.equal(done.output.duration, 2.4);
  const info = await T.probeMedia(S.renderFilePath(done.id));
  assert.equal(info.width, 1080); assert.equal(info.height, 1920); assert.ok(info.hasAudio);
  const status = await M.executeCutMcp("cut_get_render", { render_id: done.id });
  assert.match(status.render.download.url, /\/v1\/cut-download\//);
  await assert.rejects(S.deleteMedia(a.id), e => e.code === "MEDIA_IN_USE");
  await assert.rejects(S.deleteMedia(d.id), e => e.code === "MEDIA_IN_USE"); // used as overlay
});
