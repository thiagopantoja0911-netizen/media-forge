// MediaForge Cortes: storage for media, cut projects and render records.
// Everything lives under MEDIAFORGE_DATA_DIR/cut. Rendering happens on the
// server itself with ffmpeg, so no Windows worker is involved.
import { randomBytes, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { probeMedia, makeThumbnail } from "./cut-media-tools.mjs";

export const ID = /^[a-f0-9]{32}$/;
export const VIDEO_EXT = new Set(["mp4", "mov", "m4v", "webm", "mkv"]);
export const AUDIO_EXT = new Set(["mp3", "m4a", "wav", "ogg", "aac", "flac"]);
export const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp"]);
export const LIMITS = Object.freeze({
  uploadBytes: Math.min(Number(process.env.CUT_UPLOAD_LIMIT_BYTES || 500 * 1024 * 1024), 2 * 1024 * 1024 * 1024),
  chunkBytes: 8 * 1024 * 1024,
  clips: 300,
  tracks: 120,
  totalSeconds: 600,
  overlays: 80,
  minClipSeconds: 1 / 30
});
export const ROLES = new Set(["music", "sfx", "voice"]);
// k = (winAscent + winDescent) / unitsPerEm: libass sizes a font by that box,
// browsers by the em square. ASS \fs = size * height * k keeps them in step.
export const FONTS = Object.freeze({
  anton: { file: "Anton-Regular.ttf", family: "Anton", label: "Anton (impacto)", k: 1.7334, weight: 400 },
  bebas: { file: "BebasNeue-Regular.ttf", family: "Bebas Neue", label: "Bebas Neue", k: 1.3, weight: 400 },
  poppins: { file: "Poppins-Bold.ttf", family: "Poppins", label: "Poppins Bold", k: 1.762, weight: 700 },
  poppinsblack: { file: "Poppins-Black.ttf", family: "Poppins Black", label: "Poppins Black", k: 1.762, weight: 900 },
  archivo: { file: "ArchivoBlack-Regular.ttf", family: "Archivo Black", label: "Archivo Black", k: 1.347, weight: 400 },
  pacifico: { file: "Pacifico-Regular.ttf", family: "Pacifico", label: "Pacifico (manuscrita)", k: 1.935, weight: 400 },
  dmserif: { file: "DMSerifDisplay-Regular.ttf", family: "DM Serif Display", label: "DM Serif (elegante)", k: 1.371, weight: 400 }
});
export const ANIMS = new Set(["none", "fade", "slide-up", "slide-down", "slide-left", "slide-right", "pop", "typewriter"]);
export const FILTERS = new Set(["none", "vivid", "warm", "cool", "bw", "vintage", "cinema", "fade"]);
export const TRANSITIONS = new Set(["cut", "dip-black", "dip-white", "flash"]);
export const EASES = new Set(["linear", "in", "out", "inout"]);
export const CAPTION_MODES = new Set(["highlight", "pop", "word", "karaoke"]);
const HEXC = /^#[0-9a-f]{6}$/i;
const color = (v, d) => HEXC.test(v ?? "") ? v.toLowerCase() : d;
export const FORMATS = Object.freeze({
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 }
});

export const cutRoot = () => resolve(process.env.CUT_DATA_DIR || join(process.env.MEDIAFORGE_DATA_DIR || ".mediaforge", "cut"));
const dir = name => join(cutRoot(), name);
export const mediaDir = () => dir("media");
export const projectsDir = () => dir("projects");
export const rendersDir = () => dir("renders");
export const uploadsDir = () => dir("uploads");

export function newId() { return randomBytes(16).toString("hex"); }
export function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, code: code || "CUT_ERROR" });
}
function assertId(id, what = "id") {
  if (typeof id !== "string" || !ID.test(id)) throw httpError(404, what + " inválido.", "NOT_FOUND");
  return id;
}
async function ensureDirs() {
  for (const d of [mediaDir(), projectsDir(), rendersDir(), uploadsDir()]) await mkdir(d, { recursive: true, mode: 0o700 });
}
async function writeJsonAtomic(path, value) {
  const tmp = path + "." + randomBytes(4).toString("hex") + ".tmp";
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, path);
}
async function readJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
const round3 = n => Math.round(n * 1000) / 1000;
export function cleanName(name) {
  const base = String(name ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f/\\]/g, "").trim().slice(0, 120);
  return base || "arquivo";
}
export function extensionOf(name) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(name ?? ""));
  return m ? m[1].toLowerCase() : "";
}
function kindOfExtension(ext) {
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (IMAGE_EXT.has(ext)) return "image";
  return null;
}

/* ---------------- uploads (chunked, sequential) ---------------- */

export async function startUpload({ filename, totalBytes, sha256, projectId }) {
  await ensureDirs();
  if (projectId) await getProject(assertId(projectId, "projeto"));
  const name = cleanName(filename);
  const ext = extensionOf(name);
  const kind = kindOfExtension(ext);
  if (!kind) throw httpError(422, "Formato não suportado. Use MP4, MOV, WEBM, MP3, M4A, WAV, OGG, PNG ou JPG.", "UNSUPPORTED_FORMAT");
  const size = Number(totalBytes);
  if (!Number.isSafeInteger(size) || size < 16 || size > LIMITS.uploadBytes)
    throw httpError(413, "Arquivo vazio ou maior que " + Math.round(LIMITS.uploadBytes / 1048576) + " MB.", "UPLOAD_TOO_LARGE");
  if (sha256 !== undefined && sha256 !== null && !/^[a-f0-9]{64}$/.test(String(sha256)))
    throw httpError(422, "sha256 inválido.", "INVALID_SHA256");
  const id = newId();
  const session = { id, name, ext, kind, totalBytes: size, received: 0, sha256: sha256 || null, projectId: projectId || null, createdAt: new Date().toISOString() };
  await writeFile(join(uploadsDir(), id + ".part"), Buffer.alloc(0), { mode: 0o600 });
  await writeJsonAtomic(join(uploadsDir(), id + ".json"), session);
  return { uploadId: id, chunkBytes: Math.min(4 * 1024 * 1024, LIMITS.chunkBytes), received: 0, totalBytes: size };
}

export async function uploadStatus(uploadId) {
  const session = await readJson(join(uploadsDir(), assertId(uploadId, "upload") + ".json"));
  if (!session) throw httpError(404, "Upload não encontrado ou expirado.", "UPLOAD_NOT_FOUND");
  return session;
}

const uploadLocks = new Map();
export function appendUploadChunk(uploadId, offset, bytes) {
  const prev = uploadLocks.get(uploadId) || Promise.resolve();
  const run = prev.then(() => appendUploadChunkNow(uploadId, offset, bytes));
  const tail = run.catch(() => {});
  uploadLocks.set(uploadId, tail);
  tail.then(() => { if (uploadLocks.get(uploadId) === tail) uploadLocks.delete(uploadId); });
  return run;
}
async function appendUploadChunkNow(uploadId, offset, bytes) {
  const session = await uploadStatus(uploadId);
  const at = Number(offset);
  if (!Number.isSafeInteger(at) || at !== session.received)
    throw Object.assign(httpError(409, "Offset fora de ordem. Continue a partir de " + session.received + ".", "OFFSET_MISMATCH"), { expectedOffset: session.received });
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > LIMITS.chunkBytes)
    throw httpError(413, "Bloco vazio ou maior que 8 MB.", "CHUNK_TOO_LARGE");
  if (session.received + bytes.length > session.totalBytes) throw httpError(413, "Bloco passa do tamanho declarado.", "UPLOAD_OVERFLOW");
  const handle = await open(join(uploadsDir(), session.id + ".part"), "r+");
  try { await handle.write(bytes, 0, bytes.length, at); } finally { await handle.close(); }
  session.received += bytes.length;
  session.updatedAt = new Date().toISOString();
  await writeJsonAtomic(join(uploadsDir(), session.id + ".json"), session);
  return { uploadId: session.id, received: session.received, totalBytes: session.totalBytes };
}

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function finishUpload(uploadId) {
  const session = await uploadStatus(uploadId);
  if (session.received !== session.totalBytes) throw httpError(409, "Upload incompleto: " + session.received + "/" + session.totalBytes + " bytes.", "UPLOAD_INCOMPLETE");
  const part = join(uploadsDir(), session.id + ".part");
  const sha = await fileSha256(part);
  if (session.sha256 && sha !== session.sha256) {
    await discardUpload(session.id);
    throw httpError(422, "SHA-256 não confere; envie o arquivo de novo.", "SHA256_MISMATCH");
  }
  let info;
  try { info = await probeMedia(part); }
  catch { await discardUpload(session.id); throw httpError(422, "Não consegui ler esse arquivo de mídia.", "MEDIA_UNREADABLE"); }
  const kind = session.kind === "image" ? "image" : info.hasVideo ? "video" : info.hasAudio ? "audio" : null;
  if (!kind || (session.kind === "audio" && !info.hasAudio)) {
    await discardUpload(session.id);
    throw httpError(422, "O arquivo não tem vídeo nem áudio utilizável.", "MEDIA_EMPTY");
  }
  if (kind !== "image" && !(info.duration > 0.04)) {
    await discardUpload(session.id);
    throw httpError(422, "Duração da mídia não identificada.", "MEDIA_NO_DURATION");
  }
  const id = newId();
  const file = join(mediaDir(), id + "." + session.ext);
  await rename(part, file);
  await rm(join(uploadsDir(), session.id + ".json"), { force: true });
  const record = {
    id, name: session.name, ext: session.ext, kind, size: session.totalBytes, sha256: sha,
    duration: kind === "image" ? null : round3(info.duration),
    width: info.width ?? null, height: info.height ?? null, fps: info.fps ?? null,
    hasVideo: kind !== "audio" && info.hasVideo, hasAudio: kind !== "image" && info.hasAudio,
    rotation: info.rotation ?? 0, projectId: session.projectId || null,
    createdAt: new Date().toISOString(), thumbnail: false
  };
  try { record.thumbnail = await makeThumbnail(file, join(mediaDir(), id + ".thumb.png"), record); }
  catch { record.thumbnail = false; }
  await writeJsonAtomic(join(mediaDir(), id + ".json"), record);
  return record;
}

// Imports a file generated on the server (e.g. the SFX library) into the media store.
export async function importGeneratedMedia(path, name, extra = {}) {
  await ensureDirs();
  const ext = extensionOf(name);
  const kind = kindOfExtension(ext);
  if (!kind) throw httpError(422, "Formato não suportado.", "UNSUPPORTED_FORMAT");
  const info = await probeMedia(path);
  const id = newId();
  const file = join(mediaDir(), id + "." + ext);
  await rename(path, file);
  const st = await stat(file);
  const record = { id, name: cleanName(name), ext, kind, size: st.size, sha256: await fileSha256(file),
    duration: kind === "image" ? null : round3(info.duration), width: info.width ?? null, height: info.height ?? null,
    fps: info.fps ?? null, hasVideo: kind !== "audio" && info.hasVideo, hasAudio: kind !== "image" && info.hasAudio,
    rotation: 0, createdAt: new Date().toISOString(), thumbnail: false, ...extra };
  try { record.thumbnail = await makeThumbnail(file, join(mediaDir(), id + ".thumb.png"), record); } catch { record.thumbnail = false; }
  await writeJsonAtomic(join(mediaDir(), id + ".json"), record);
  return record;
}

export async function discardUpload(uploadId) {
  assertId(uploadId, "upload");
  await rm(join(uploadsDir(), uploadId + ".part"), { force: true });
  await rm(join(uploadsDir(), uploadId + ".json"), { force: true });
}

export async function cleanupStaleUploads(maxAgeMs = 24 * 3600 * 1000) {
  await ensureDirs();
  const now = Date.now();
  for (const name of await readdir(uploadsDir())) {
    const path = join(uploadsDir(), name);
    try { const st = await stat(path); if (now - st.mtimeMs > maxAgeMs) await rm(path, { force: true }); } catch {}
  }
}

/* ---------------- media ---------------- */

export async function getMedia(id) {
  const record = await readJson(join(mediaDir(), assertId(id, "mídia") + ".json"));
  if (!record) throw httpError(404, "Mídia não encontrada.", "MEDIA_NOT_FOUND");
  return record;
}
export function mediaFilePath(record) { return join(mediaDir(), record.id + "." + record.ext); }
export function mediaThumbPath(record) { return join(mediaDir(), record.id + ".thumb.png"); }

// projectId given: the shared SFX library plus that project's own media.
// projectId "none": media that belong to no project. Omitted: everything.
export async function listMedia({ kind, projectId } = {}) {
  await ensureDirs();
  const out = [];
  for (const name of await readdir(mediaDir())) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    const record = await readJson(join(mediaDir(), name));
    if (!record || (kind && record.kind !== kind)) continue;
    if (projectId === "none" ? (record.library || record.projectId) : projectId ? !(record.library || record.projectId === projectId) : false) continue;
    out.push(record);
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function renameMedia(id, name) {
  const record = await getMedia(id);
  record.name = cleanName(name);
  await writeJsonAtomic(join(mediaDir(), id + ".json"), record);
  return record;
}

export async function deleteMedia(id) {
  const record = await getMedia(id);
  const users = (await listProjects()).filter(p => mediaIdsOf(p).has(id)).map(p => p.title);
  if (users.length) throw httpError(409, "Mídia em uso em: " + users.slice(0, 5).join(", ") + ". Tire da timeline antes de apagar.", "MEDIA_IN_USE");
  await rm(mediaFilePath(record), { force: true });
  await rm(mediaThumbPath(record), { force: true });
  await rm(join(mediaDir(), id + ".json"), { force: true });
  return { ok: true, id };
}

/* ---------------- projects ---------------- */

export function mediaIdsOf(project) {
  return new Set([...(project.clips || []).map(c => c.mediaId), ...(project.tracks || []).map(t => t.mediaId),
    ...(project.overlays || []).filter(o => o.mediaId).map(o => o.mediaId)]);
}

function num(value, field, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw httpError(422, "Campo inválido: " + field + ".", "INVALID_FIELD");
  return round3(n);
}
function itemId(value) { return typeof value === "string" && /^[a-z0-9_-]{1,40}$/i.test(value) ? value : newId().slice(0, 12); }

export function makeCutProject({ title, aspectRatio = "9:16", fps = 30 } = {}) {
  const format = FORMATS[aspectRatio] || FORMATS["9:16"];
  const now = new Date().toISOString();
  return {
    id: newId(), kind: "cut-project", version: 1, title: cleanName(title || "Novo corte"), revision: 0,
    aspectRatio: FORMATS[aspectRatio] ? aspectRatio : "9:16", width: format.width, height: format.height,
    fps: [24, 25, 30, 60].includes(Number(fps)) ? Number(fps) : 30, fit: "cover",
    clipAudio: { volume: 1, muted: false }, clips: [], tracks: [], overlays: [], createdAt: now, updatedAt: now
  };
}

// Normalizes and validates the editable fields. mediaLookup(id) -> media record.
export async function normalizeCutProject(input, mediaLookup) {
  const p = { ...input };
  if (!FORMATS[p.aspectRatio]) throw httpError(422, "Formato inválido (use 9:16, 16:9, 1:1 ou 4:5).", "INVALID_FORMAT");
  p.width = FORMATS[p.aspectRatio].width; p.height = FORMATS[p.aspectRatio].height;
  if (![24, 25, 30, 60].includes(Number(p.fps))) throw httpError(422, "FPS inválido (24, 25, 30 ou 60).", "INVALID_FPS");
  p.fps = Number(p.fps);
  p.fit = p.fit === "contain" ? "contain" : "cover";
  p.title = cleanName(p.title);
  const ca = p.clipAudio && typeof p.clipAudio === "object" ? p.clipAudio : {};
  p.clipAudio = { volume: num(ca.volume ?? 1, "clipAudio.volume", { min: 0, max: 2 }), muted: ca.muted === true };
  if (!Array.isArray(p.clips) || p.clips.length > LIMITS.clips) throw httpError(422, "Lista de clipes inválida (máx. " + LIMITS.clips + ").", "INVALID_CLIPS");
  if (!Array.isArray(p.tracks ?? []) || (p.tracks ?? []).length > LIMITS.tracks) throw httpError(422, "Lista de faixas inválida (máx. " + LIMITS.tracks + ").", "INVALID_TRACKS");
  const cache = new Map();
  const media = async id => {
    if (!cache.has(id)) cache.set(id, await mediaLookup(assertId(id, "mídia")));
    return cache.get(id);
  };
  const frame = 1 / p.fps;
  const clips = [];
  let total = 0;
  for (const [i, raw] of p.clips.entries()) {
    const m = await media(raw?.mediaId);
    if (m.kind === "audio") throw httpError(422, "Clipe " + (i + 1) + ": use vídeo ou imagem na trilha de vídeo.", "CLIP_NOT_VISUAL");
    const clip = { id: itemId(raw.id), mediaId: m.id };
    if (m.kind === "image") {
      clip.in = 0;
      clip.out = num(raw.out ?? raw.duration ?? 2, "clips[" + i + "].out", { min: frame, max: 60 });
    } else {
      clip.in = num(raw.in ?? 0, "clips[" + i + "].in", { min: 0, max: m.duration });
      clip.out = num(raw.out ?? m.duration, "clips[" + i + "].out", { min: 0, max: 86400 });
      clip.out = Math.min(clip.out, m.duration);
    }
    if (clip.out - clip.in < frame - 1e-6) throw httpError(422, "Clipe " + (i + 1) + ": duração menor que 1 quadro.", "CLIP_TOO_SHORT");
    if (raw.volume !== undefined) clip.volume = num(raw.volume, "clips[" + i + "].volume", { min: 0, max: 2 });
    if (raw.speed !== undefined && Number(raw.speed) !== 1) clip.speed = num(raw.speed, "clips[" + i + "].speed", { min: 0.25, max: 4 });
    if (raw.filter && raw.filter !== "none") {
      if (!FILTERS.has(raw.filter)) throw httpError(422, "Clipe " + (i + 1) + ": filtro inválido.", "INVALID_FILTER");
      clip.filter = raw.filter;
    }
    const adj = raw.adjust && typeof raw.adjust === "object" ? raw.adjust : null;
    if (adj) {
      const a = {
        brightness: num(adj.brightness ?? 0, "clips[" + i + "].adjust.brightness", { min: -0.5, max: 0.5 }),
        contrast: num(adj.contrast ?? 1, "clips[" + i + "].adjust.contrast", { min: 0.3, max: 2 }),
        saturation: num(adj.saturation ?? 1, "clips[" + i + "].adjust.saturation", { min: 0, max: 3 })
      };
      if (a.brightness !== 0 || a.contrast !== 1 || a.saturation !== 1) clip.adjust = a;
    }
    if (Array.isArray(raw.cam) && raw.cam.length) {
      const len = (clip.out - clip.in) / (clip.speed || 1);
      if (raw.cam.length > 40) throw httpError(422, "Clipe " + (i + 1) + ": máximo 40 keyframes de câmera.", "TOO_MANY_KEYFRAMES");
      clip.cam = raw.cam.map((k, j) => ({
        t: num(Math.min(Number(k.t ?? 0), len), "clips[" + i + "].cam[" + j + "].t", { min: 0, max: len }),
        zoom: num(k.zoom ?? 1, "clips[" + i + "].cam[" + j + "].zoom", { min: 1, max: 5 }),
        x: num(k.x ?? 0, "clips[" + i + "].cam[" + j + "].x", { min: -0.5, max: 0.5 }),
        y: num(k.y ?? 0, "clips[" + i + "].cam[" + j + "].y", { min: -0.5, max: 0.5 }),
        rotation: num(k.rotation ?? 0, "clips[" + i + "].cam[" + j + "].rotation", { min: -45, max: 45 }),
        ease: EASES.has(k.ease) ? k.ease : "inout"
      })).sort((a, b) => a.t - b.t);
    }
    if (raw.shake !== undefined && Number(raw.shake) > 0) clip.shake = num(raw.shake, "clips[" + i + "].shake", { min: 0, max: 1 });
    if (raw.motionBlur === true) clip.motionBlur = true;
    if (raw.transition && raw.transition !== "cut") {
      if (!TRANSITIONS.has(raw.transition)) throw httpError(422, "Clipe " + (i + 1) + ": transição inválida.", "INVALID_TRANSITION");
      clip.transition = raw.transition;
      clip.transitionDuration = num(raw.transitionDuration ?? 0.2, "clips[" + i + "].transitionDuration", { min: 0.05, max: 1 });
    }
    total += (clip.out - clip.in) / (clip.speed || 1);
    clips.push(clip);
  }
  if (total > LIMITS.totalSeconds) throw httpError(422, "Vídeo passa de " + LIMITS.totalSeconds + " s.", "TOO_LONG");
  const tracks = [];
  for (const [i, raw] of (p.tracks ?? []).entries()) {
    const m = await media(raw?.mediaId);
    if (!m.hasAudio) throw httpError(422, "Faixa " + (i + 1) + ": a mídia não tem áudio.", "TRACK_NO_AUDIO");
    const t = { id: itemId(raw.id), mediaId: m.id, role: ROLES.has(raw.role) ? raw.role : "sfx" };
    t.start = num(raw.start ?? 0, "tracks[" + i + "].start", { min: 0, max: LIMITS.totalSeconds });
    t.in = num(raw.in ?? 0, "tracks[" + i + "].in", { min: 0, max: m.duration });
    t.out = Math.min(num(raw.out ?? m.duration, "tracks[" + i + "].out", { min: 0, max: 86400 }), m.duration);
    if (t.out - t.in < 0.02) throw httpError(422, "Faixa " + (i + 1) + ": curta demais.", "TRACK_TOO_SHORT");
    t.volume = num(raw.volume ?? (t.role === "music" ? 0.5 : 1), "tracks[" + i + "].volume", { min: 0, max: 2 });
    t.fadeIn = num(raw.fadeIn ?? 0, "tracks[" + i + "].fadeIn", { min: 0, max: 10 });
    t.fadeOut = num(raw.fadeOut ?? 0, "tracks[" + i + "].fadeOut", { min: 0, max: 10 });
    tracks.push(t);
  }
  if (!Array.isArray(p.overlays ?? []) || (p.overlays ?? []).length > LIMITS.overlays) throw httpError(422, "Lista de camadas inválida (máx. " + LIMITS.overlays + ").", "INVALID_OVERLAYS");
  const overlays = [];
  for (const [i, raw] of (p.overlays ?? []).entries()) {
    const where = "overlays[" + i + "]";
    const type = raw?.type === "image" ? "image" : raw?.type === "caption" ? "caption" : "text";
    if (type === "caption") {
      const words = Array.isArray(raw.words) ? raw.words : [];
      if (!words.length || words.length > 3000) throw httpError(422, "Legenda " + (i + 1) + ": lista de palavras vazia ou grande demais.", "INVALID_CAPTION");
      const ws = words.map((w, j) => ({
        w: String(w?.w ?? "").replace(/[\u0000-\u001f\u007f{}\\]/g, "").trim().slice(0, 40),
        s: num(w?.s, where + ".words[" + j + "].s", { min: 0, max: LIMITS.totalSeconds }),
        e: num(w?.e, where + ".words[" + j + "].e", { min: 0, max: LIMITS.totalSeconds })
      })).filter(w => w.w).map(w => ({ ...w, e: Math.max(w.e, w.s + 0.04) })).sort((a, b) => a.s - b.s);
      if (!ws.length) continue;
      overlays.push({ id: itemId(raw.id), type, words: ws, start: ws[0].s, end: ws[ws.length - 1].e,
        x: num(raw.x ?? 0.5, where + ".x", { min: -0.5, max: 1.5 }), y: num(raw.y ?? 0.72, where + ".y", { min: -0.5, max: 1.5 }),
        opacity: num(raw.opacity ?? 1, where + ".opacity", { min: 0, max: 1 }),
        font: Object.hasOwn(FONTS, raw.font) ? raw.font : "poppinsblack",
        size: num(raw.size ?? 0.055, where + ".size", { min: 0.015, max: 0.3 }),
        color: color(raw.color, "#ffffff"), highlight: color(raw.highlight, "#f5d90a"),
        stroke: color(raw.stroke, "#000000"), strokeWidth: num(raw.strokeWidth ?? 0.08, where + ".strokeWidth", { min: 0, max: 0.3 }),
        shadow: raw.shadow !== false, uppercase: raw.uppercase !== false,
        glowColor: color(raw.glowColor, "#f5d90a"), glowSize: num(raw.glowSize ?? 0, where + ".glowSize", { min: 0, max: 1 }),
        group: Math.round(num(raw.group ?? 3, where + ".group", { min: 1, max: 8 })),
        mode: CAPTION_MODES.has(raw.mode) ? raw.mode : "highlight" });
      continue;
    }
    const o = { id: itemId(raw?.id), type,
      start: num(raw.start ?? 0, where + ".start", { min: 0, max: LIMITS.totalSeconds }),
      end: num(raw.end ?? (Number(raw.start ?? 0) + 2), where + ".end", { min: 0, max: LIMITS.totalSeconds }),
      x: num(raw.x ?? 0.5, where + ".x", { min: -0.5, max: 1.5 }),
      y: num(raw.y ?? (type === "text" ? 0.2 : 0.5), where + ".y", { min: -0.5, max: 1.5 }),
      opacity: num(raw.opacity ?? 1, where + ".opacity", { min: 0, max: 1 }),
      animIn: ANIMS.has(raw.animIn) ? raw.animIn : "fade",
      animOut: ANIMS.has(raw.animOut) && raw.animOut !== "typewriter" ? raw.animOut : "fade" };
    if (o.end - o.start < 0.05) throw httpError(422, "Camada " + (i + 1) + ": tempo inválido.", "OVERLAY_TIME");
    if (type === "text") {
      o.text = String(raw.text ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f{}\\]/g, "").slice(0, 300);
      if (!o.text.trim()) continue;
      o.font = Object.hasOwn(FONTS, raw.font) ? raw.font : "anton";
      o.size = num(raw.size ?? 0.07, where + ".size", { min: 0.015, max: 0.3 });
      o.color = /^#[0-9a-f]{6}$/i.test(raw.color ?? "") ? raw.color.toLowerCase() : "#ffffff";
      o.stroke = /^#[0-9a-f]{6}$/i.test(raw.stroke ?? "") ? raw.stroke.toLowerCase() : "#000000";
      o.strokeWidth = num(raw.strokeWidth ?? 0.06, where + ".strokeWidth", { min: 0, max: 0.3 });
      o.shadow = raw.shadow !== false;
      o.box = raw.box === true;
      o.boxColor = /^#[0-9a-f]{6}$/i.test(raw.boxColor ?? "") ? raw.boxColor.toLowerCase() : "#000000";
      o.uppercase = raw.uppercase === true;
      o.align = ["left", "center", "right"].includes(raw.align) ? raw.align : "center";
      o.glowColor = color(raw.glowColor, "#ffd84d");
      o.glowSize = num(raw.glowSize ?? 0, where + ".glowSize", { min: 0, max: 1 });
    } else {
      const m = await media(raw.mediaId);
      if (m.kind !== "image") throw httpError(422, "Camada " + (i + 1) + ": use uma imagem (PNG/JPG/WEBP).", "OVERLAY_NOT_IMAGE");
      o.mediaId = m.id;
      o.width = num(raw.width ?? 0.4, where + ".width", { min: 0.02, max: 2 });
    }
    if (Array.isArray(raw.kf) && raw.kf.length) {
      if (raw.kf.length > 40) throw httpError(422, "Camada " + (i + 1) + ": máximo 40 keyframes.", "TOO_MANY_KEYFRAMES");
      const len = o.end - o.start;
      o.kf = raw.kf.map((k, j) => {
        const w = where + ".kf[" + j + "]";
        const out = { t: num(Math.min(Number(k.t ?? 0), len), w + ".t", { min: 0, max: len }), ease: EASES.has(k.ease) ? k.ease : "inout" };
        if (k.x !== undefined) out.x = num(k.x, w + ".x", { min: -0.5, max: 1.5 });
        if (k.y !== undefined) out.y = num(k.y, w + ".y", { min: -0.5, max: 1.5 });
        if (k.scale !== undefined) out.scale = num(k.scale, w + ".scale", { min: 0.05, max: 10 });
        if (k.rotation !== undefined) out.rotation = num(k.rotation, w + ".rotation", { min: -3600, max: 3600 });
        if (k.opacity !== undefined) out.opacity = num(k.opacity, w + ".opacity", { min: 0, max: 1 });
        return out;
      }).sort((a, b) => a.t - b.t);
    }
    overlays.push(o);
  }
  p.clips = clips; p.tracks = tracks; p.overlays = overlays;
  delete p.texts;
  return p;
}

export function projectDuration(project) {
  return round3((project.clips || []).reduce((s, c) => s + (c.out - c.in) / (c.speed || 1), 0));
}

export async function createProject(options) {
  await ensureDirs();
  const project = makeCutProject(options || {});
  if (options?.clips || options?.tracks || options?.overlays) {
    Object.assign(project, await normalizeCutProject({ ...project, clips: options.clips || [], tracks: options.tracks || [], overlays: options.overlays || [] }, getMedia));
  }
  project.revision = 1;
  project.duration = projectDuration(project);
  await writeJsonAtomic(join(projectsDir(), project.id + ".json"), project);
  return project;
}

export async function getProject(id) {
  const project = await readJson(join(projectsDir(), assertId(id, "projeto") + ".json"));
  if (!project) throw httpError(404, "Projeto não encontrado.", "PROJECT_NOT_FOUND");
  return project;
}

export async function listProjects() {
  await ensureDirs();
  const out = [];
  for (const name of await readdir(projectsDir())) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    const p = await readJson(join(projectsDir(), name));
    if (p) out.push(p);
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

const EDITABLE = ["title", "aspectRatio", "fps", "fit", "clipAudio", "clips", "tracks", "overlays"];
let writeChain = Promise.resolve();
export function updateProject(id, patch, expectedRevision) {
  const run = writeChain.then(async () => {
    const current = await getProject(id);
    if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== current.revision)
      throw Object.assign(httpError(409, "O projeto mudou em outro lugar (revisão " + current.revision + "). Recarregue.", "REVISION_CONFLICT"), { revision: current.revision });
    const next = { ...current };
    for (const key of EDITABLE) if (patch && Object.hasOwn(patch, key)) next[key] = patch[key];
    const normalized = await normalizeCutProject(next, getMedia);
    normalized.revision = current.revision + 1;
    normalized.updatedAt = new Date().toISOString();
    normalized.duration = projectDuration(normalized);
    await writeJsonAtomic(join(projectsDir(), id + ".json"), normalized);
    return normalized;
  });
  writeChain = run.catch(() => {});
  return run;
}

// Deletes the project and the media that were uploaded to it (unless another project still uses them).
export async function deleteProject(id) {
  await getProject(id);
  await rm(join(projectsDir(), id + ".json"), { force: true });
  const others = new Set();
  for (const p of await listProjects()) for (const m of mediaIdsOf(p)) others.add(m);
  let removedMedia = 0;
  for (const m of await listMedia({ projectId: id })) {
    if (m.library || m.projectId !== id || others.has(m.id)) continue;
    await rm(mediaFilePath(m), { force: true }); await rm(mediaThumbPath(m), { force: true });
    await rm(join(mediaDir(), m.id + ".json"), { force: true }); removedMedia++;
  }
  return { ok: true, id, removedMedia };
}

// One-time on boot: media uploaded before projects owned their media go to the first project that uses them.
export async function assignLegacyMedia() {
  const projects = await listProjects();
  let assigned = 0;
  for (const m of await listMedia({ projectId: "none" })) {
    const owner = projects.find(p => mediaIdsOf(p).has(m.id));
    if (!owner) continue;
    await writeJsonAtomic(join(mediaDir(), m.id + ".json"), { ...m, projectId: owner.id }); assigned++;
  }
  return assigned;
}

/* ---------------- render records ---------------- */

export async function saveRender(record) {
  await ensureDirs();
  record.updatedAt = new Date().toISOString();
  await writeJsonAtomic(join(rendersDir(), assertId(record.id, "render") + ".json"), record);
  return record;
}
export async function getRender(id) {
  const r = await readJson(join(rendersDir(), assertId(id, "render") + ".json"));
  if (!r) throw httpError(404, "Render não encontrado.", "RENDER_NOT_FOUND");
  return r;
}
export function renderFilePath(id) { return join(rendersDir(), assertId(id, "render") + ".mp4"); }
export async function listRenders({ projectId, limit = 50 } = {}) {
  await ensureDirs();
  const out = [];
  for (const name of await readdir(rendersDir())) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    const r = await readJson(join(rendersDir(), name));
    if (r && (!projectId || r.projectId === projectId)) out.push(r);
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}
export async function deleteRender(id) {
  const r = await getRender(id);
  if (["queued", "processing"].includes(r.status)) throw httpError(409, "Cancele o render antes de apagar.", "RENDER_ACTIVE");
  await rm(renderFilePath(id), { force: true });
  await rm(join(rendersDir(), id + ".json"), { force: true });
  return { ok: true, id };
}
export async function fileStat(path) { try { return await stat(path); } catch { return null; } }
