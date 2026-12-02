// HTTP routes for MediaForge Cortes (editor de cortes online).
//   /cortes                 editor UI (admin session)
//   /api/cut/...            JSON API (admin session, same-origin for writes)
//   /v1/cut-download/:id    signed, expiring MP4 link (for MCP/chat delivery)
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  LIMITS, FORMATS, FONTS, FILTERS, TRANSITIONS, ANIMS, startUpload, appendUploadChunk, finishUpload, discardUpload, uploadStatus,
  listMedia, assignLegacyMedia, getMedia, renameMedia, deleteMedia, mediaFilePath, mediaThumbPath,
  listProjects, createProject, getProject, updateProject, deleteProject,
  getRender, listRenders, renderFilePath, deleteRender, fileStat, httpError, ID, cleanupStaleUploads
} from "./cut-store.mjs";
import { requestRender, cancelRender, publicRender, recoverRenders, verifyRenderSignature, signedRenderUrl } from "./cut-render.mjs";
import { ffmpegAvailable, mediaBinaries } from "./cut-media-tools.mjs";
import { ensureSfxLibrary } from "./cut-sfx.mjs";
import { startCaptionJob, getCaptionJob, captionEngineStatus } from "./cut-captions.mjs";
import { detectBeats } from "./cut-beats.mjs";

const SECURITY = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };
const STATIC = new Map([
  ["/cortes", ["index.html", "text/html; charset=utf-8"]],
  ["/cortes/", ["index.html", "text/html; charset=utf-8"]],
  ["/cortes/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/cortes/style.css", ["style.css", "text/css; charset=utf-8"]]
]);
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; form-action 'none'";
const MIME = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

let booted = false;
export async function bootCutStudio() {
  if (booted) return;
  booted = true;
  try { await cleanupStaleUploads(); await recoverRenders(); await assignLegacyMedia(); ensureSfxLibrary(); }
  catch (error) { console.error("[cut] boot recovery failed:", error?.message || error); }
}

export function cutHealth() {
  const b = mediaBinaries();
  return { online: ffmpegAvailable(), renderer: "ffmpeg-server", ffmpeg: b.ffmpegSource, ffprobe: b.ffprobeSource,
    message: ffmpegAvailable() ? "Render de cortes 100% online (servidor)." : "ffmpeg indisponível no servidor." };
}

function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...SECURITY });
  res.end(JSON.stringify(data));
}
function fail(res, error) {
  const status = Number(error.status) || (error instanceof SyntaxError ? 400 : 500);
  if (status >= 500) console.error("[cut]", error?.stack || error);
  json(res, status, { ok: false, error: error.code || "CUT_ERROR", message: status >= 500 ? "Erro interno no editor de cortes." : error.message,
    ...(error.expectedOffset !== undefined ? { expectedOffset: error.expectedOffset } : {}),
    ...(error.revision !== undefined ? { revision: error.revision } : {}) });
}
function assertSameOrigin(request) {
  const site = String(request.headers["sec-fetch-site"] || "").toLowerCase();
  if (site && !["none", "same-origin"].includes(site)) throw httpError(403, "Origem cruzada não autorizada.", "CROSS_ORIGIN");
  const origin = request.headers.origin;
  if (origin && request.headers.host) {
    let host = ""; try { host = new URL(origin).host.toLowerCase(); } catch {}
    if (host !== String(request.headers.host).toLowerCase()) throw httpError(403, "Origem cruzada não autorizada.", "CROSS_ORIGIN");
  }
}
async function readJsonBody(request, max = 2_000_000) {
  let size = 0; const parts = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > max) throw httpError(413, "Corpo grande demais.", "BODY_TOO_LARGE");
    parts.push(chunk);
  }
  const text = Buffer.concat(parts).toString("utf8");
  return text ? JSON.parse(text) : {};
}
async function readBinaryBody(request, max) {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw httpError(413, "Bloco maior que " + Math.round(max / 1048576) + " MB.", "CHUNK_TOO_LARGE");
  let size = 0; const parts = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > max) throw httpError(413, "Bloco grande demais.", "CHUNK_TOO_LARGE");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

// Streams a file with HTTP Range support (needed for <video> seeking).
async function streamFile(request, response, path, type, { download } = {}) {
  const st = await fileStat(path);
  if (!st?.isFile()) throw httpError(404, "Arquivo não encontrado.", "FILE_NOT_FOUND");
  const head = { "content-type": type, "accept-ranges": "bytes", "x-content-type-options": "nosniff", "cache-control": "private, max-age=3600", "referrer-policy": "no-referrer" };
  if (download) head["content-disposition"] = 'attachment; filename="' + download.replace(/[^a-zA-Z0-9._-]+/g, "-") + '"';
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range || ""));
  let start = 0, end = st.size - 1, status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1; }
    else { start = Math.max(0, st.size - Number(range[2])); }
    if (!(start <= end && start < st.size)) { response.writeHead(416, { "content-range": "bytes */" + st.size, ...SECURITY }); response.end(); return; }
    status = 206; head["content-range"] = "bytes " + start + "-" + end + "/" + st.size;
  }
  head["content-length"] = String(end - start + 1);
  response.writeHead(status, head);
  if (request.method === "HEAD") return response.end();
  const stream = createReadStream(path, { start, end });
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}

const projectView = p => ({ ...p });
const mediaView = m => ({ ...m, fileUrl: "/api/cut/media/" + m.id + "/file", thumbUrl: m.thumbnail ? "/api/cut/media/" + m.id + "/thumb" : null });
const renderView = r => {
  const v = publicRender(r);
  if (r.status === "completed") { v.fileUrl = "/api/cut/renders/" + r.id + "/file"; v.downloadUrl = v.fileUrl + "?download=1"; }
  return v;
};

export async function handleCutSignedDownload({ request, response, url }) {
  if (!url.pathname.startsWith("/v1/cut-download/")) return false;
  try {
    if (request.method !== "GET" && request.method !== "HEAD") throw httpError(405, "Método não permitido.", "METHOD_NOT_ALLOWED");
    const id = url.pathname.slice("/v1/cut-download/".length);
    if (!verifyRenderSignature(id, url.searchParams.get("expires"), url.searchParams.get("signature")))
      throw httpError(403, "Link inválido ou expirado.", "LINK_INVALID_OR_EXPIRED");
    const r = await getRender(id);
    if (r.status !== "completed") throw httpError(404, "Render não está pronto.", "RENDER_NOT_READY");
    await streamFile(request, response, renderFilePath(id), "video/mp4", { download: (r.title || "corte") + ".mp4" });
  } catch (error) { fail(response, error); }
  return true;
}

export async function handleCutStudioHttp({ request, response, url, isAdminSession }) {
  const path = url.pathname;
  if (!(path === "/cortes" || path.startsWith("/cortes/") || path.startsWith("/api/cut/"))) return false;
  bootCutStudio();
  if (!(await isAdminSession(request))) {
    if (path.startsWith("/api/")) json(response, 401, { ok: false, error: "AUTH_REQUIRED", message: "Entre no painel primeiro." });
    else { response.writeHead(303, { location: "/dashboard?next=/cortes", ...SECURITY }); response.end(); }
    return true;
  }
  try {
    const fontMatch = /^\/cortes\/fonts\/([A-Za-z0-9-]+\.(?:ttf|txt))$/.exec(path);
    if (fontMatch && ["GET", "HEAD"].includes(request.method)) {
      const allowed = new Set([...Object.values(FONTS).map(f => f.file)]);
      if (!allowed.has(fontMatch[1]) && !/^OFL-[a-z]+\.txt$/.test(fontMatch[1])) throw httpError(404, "Fonte não encontrada.", "NOT_FOUND");
      const body = await readFile(new URL("../../cut-studio/fonts/" + fontMatch[1], import.meta.url));
      response.writeHead(200, { "content-type": fontMatch[1].endsWith(".ttf") ? "font/ttf" : "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400" });
      return response.end(request.method === "HEAD" ? "" : body), true;
    }
    if (STATIC.has(path)) {
      if (!["GET", "HEAD"].includes(request.method)) throw httpError(405, "Método não permitido.", "METHOD_NOT_ALLOWED");
      const [file, type] = STATIC.get(path);
      const body = await readFile(new URL("../../cut-studio/" + file, import.meta.url));
      response.writeHead(200, { "content-type": type, ...SECURITY, ...(type.startsWith("text/html") ? { "content-security-policy": PAGE_CSP } : {}) });
      return response.end(request.method === "HEAD" ? "" : body), true;
    }
    if (!path.startsWith("/api/cut/")) throw httpError(404, "Não encontrado.", "NOT_FOUND");
    const p = path.split("/").filter(Boolean).slice(2); // after api/cut
    const m = request.method;
    if (!["GET", "HEAD"].includes(m)) assertSameOrigin(request);

    if (p[0] === "status" && m === "GET") return json(response, 200, { ok: true, renderer: cutHealth(), limits: LIMITS, formats: FORMATS,
      fonts: Object.entries(FONTS).map(([id, f]) => ({ id, ...f, url: "/cortes/fonts/" + f.file })),
      filters: [...FILTERS], transitions: [...TRANSITIONS], animations: [...ANIMS], captions: captionEngineStatus() }), true;

    // uploads
    if (p[0] === "uploads" && p.length === 1 && m === "POST") {
      const body = await readJsonBody(request);
      return json(response, 201, { ok: true, ...(await startUpload({ filename: body.filename, totalBytes: body.size, sha256: body.sha256, projectId: body.projectId })) }), true;
    }
    if (p[0] === "uploads" && p.length === 2 && ID.test(p[1])) {
      if (m === "PUT") {
        const bytes = await readBinaryBody(request, LIMITS.chunkBytes);
        return json(response, 200, { ok: true, ...(await appendUploadChunk(p[1], url.searchParams.get("offset"), bytes)) }), true;
      }
      if (m === "GET") { const s = await uploadStatus(p[1]); return json(response, 200, { ok: true, received: s.received, totalBytes: s.totalBytes }), true; }
      if (m === "DELETE") { await discardUpload(p[1]); return json(response, 200, { ok: true }), true; }
    }
    if (p[0] === "uploads" && p.length === 3 && ID.test(p[1]) && p[2] === "finish" && m === "POST")
      return json(response, 201, { ok: true, media: mediaView(await finishUpload(p[1])) }), true;

    // media
    if (p[0] === "media" && p.length === 1 && m === "GET") {
      const kind = ["video", "audio", "image"].includes(url.searchParams.get("kind")) ? url.searchParams.get("kind") : undefined;
      return json(response, 200, { ok: true, media: (await listMedia({ kind, projectId: ID.test(url.searchParams.get("projectId") || "") || url.searchParams.get("projectId") === "none" ? url.searchParams.get("projectId") : undefined })).map(mediaView) }), true;
    }
    if (p[0] === "media" && ID.test(p[1] || "")) {
      if (p.length === 2 && m === "GET") return json(response, 200, { ok: true, media: mediaView(await getMedia(p[1])) }), true;
      if (p.length === 2 && m === "PATCH") { const b = await readJsonBody(request); return json(response, 200, { ok: true, media: mediaView(await renameMedia(p[1], b.name)) }), true; }
      if (p.length === 2 && m === "DELETE") return json(response, 200, await deleteMedia(p[1])), true;
      if (p.length === 3 && p[2] === "file" && ["GET", "HEAD"].includes(m)) {
        const rec = await getMedia(p[1]);
        return await streamFile(request, response, mediaFilePath(rec), MIME[rec.ext] || "application/octet-stream"), true;
      }
      if (p.length === 3 && p[2] === "beats" && m === "GET") {
        const rec = await getMedia(p[1]);
        if (!rec.hasAudio) throw httpError(422, "Essa mídia não tem som.", "NO_AUDIO");
        const r = await detectBeats(mediaFilePath(rec));
        return json(response, 200, { ok: true, bpm: r.bpm, confidence: r.confidence, beatTimes: r.beatTimes, interval: r.beatIntervalSeconds }), true;
      }
      if (p.length === 3 && p[2] === "thumb" && ["GET", "HEAD"].includes(m)) {
        const rec = await getMedia(p[1]);
        return await streamFile(request, response, mediaThumbPath(rec), "image/png"), true;
      }
    }

    // projects
    if (p[0] === "projects" && p.length === 1) {
      if (m === "GET") return json(response, 200, { ok: true, projects: (await listProjects()).map(x => ({ id: x.id, title: x.title, aspectRatio: x.aspectRatio, duration: x.duration, revision: x.revision, updatedAt: x.updatedAt, clipCount: x.clips.length })) }), true;
      if (m === "POST") {
        const b = await readJsonBody(request);
        return json(response, 201, { ok: true, project: projectView(await createProject({ title: b.title, aspectRatio: b.aspectRatio, fps: b.fps })) }), true;
      }
    }
    if (p[0] === "projects" && ID.test(p[1] || "")) {
      if (p.length === 2 && m === "GET") return json(response, 200, { ok: true, project: projectView(await getProject(p[1])) }), true;
      if (p.length === 2 && m === "PUT") {
        const b = await readJsonBody(request);
        return json(response, 200, { ok: true, project: projectView(await updateProject(p[1], b.project || {}, b.expectedRevision)) }), true;
      }
      if (p.length === 2 && m === "DELETE") return json(response, 200, await deleteProject(p[1])), true;
      if (p.length === 3 && p[2] === "render" && m === "POST") return json(response, 202, { ok: true, render: renderView(await requestRender(p[1], { requestedBy: "editor" })) }), true;
      if (p.length === 3 && p[2] === "captions" && m === "POST") {
        const j = await startCaptionJob(p[1]);
        return json(response, 202, { ok: true, job: { id: j.id, status: j.status, stage: j.stage, progress: j.progress } }), true;
      }
      if (p.length === 3 && p[2] === "renders" && m === "GET") return json(response, 200, { ok: true, renders: (await listRenders({ projectId: p[1], limit: 20 })).map(renderView) }), true;
    }

    if (p[0] === "jobs" && ID.test(p[1] || "") && p.length === 2 && m === "GET") return json(response, 200, { ok: true, job: getCaptionJob(p[1]) }), true;

    // renders
    if (p[0] === "renders" && p.length === 1 && m === "GET") return json(response, 200, { ok: true, renders: (await listRenders({ limit: 30 })).map(renderView) }), true;
    if (p[0] === "renders" && ID.test(p[1] || "")) {
      if (p.length === 2 && m === "GET") {
        const r = await getRender(p[1]);
        return json(response, 200, { ok: true, render: renderView(r), ...(r.status === "completed" ? { shareLink: signedRenderUrl(r.id) } : {}) }), true;
      }
      if (p.length === 2 && m === "DELETE") return json(response, 200, await deleteRender(p[1])), true;
      if (p.length === 3 && p[2] === "cancel" && m === "POST") return json(response, 200, { ok: true, render: renderView(await cancelRender(p[1])) }), true;
      if (p.length === 3 && p[2] === "file" && ["GET", "HEAD"].includes(m)) {
        const r = await getRender(p[1]);
        if (r.status !== "completed") throw httpError(404, "Render não está pronto.", "RENDER_NOT_READY");
        return await streamFile(request, response, renderFilePath(r.id), "video/mp4", url.searchParams.get("download") ? { download: (r.title || "corte") + ".mp4" } : {}), true;
      }
    }
    throw httpError(404, "Rota não encontrada.", "NOT_FOUND");
  } catch (error) {
    if (!response.headersSent) fail(response, error); else response.destroy();
    return true;
  }
}
