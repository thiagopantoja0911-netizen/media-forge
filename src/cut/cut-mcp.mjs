// MCP tools for MediaForge Cortes. Exposed by the MediaForge /mcp endpoint and,
// through the shared catalog, by the Unific/Browser connector.
import {
  startUpload, appendUploadChunk, finishUpload, listMedia, listProjects,
  createProject, getProject, updateProject, getRender, listRenders, httpError, LIMITS
} from "./cut-store.mjs";
import { requestRender, publicRender, signedRenderUrl, publicBaseUrl } from "./cut-render.mjs";
import { cutHealth } from "./cut-http.mjs";

const HEX = "^[a-f0-9]{32}$";
const clipSchema = {
  type: "object", additionalProperties: false, required: ["media_id"],
  properties: {
    media_id: { type: "string", pattern: HEX },
    in: { type: "number", minimum: 0, description: "Início no arquivo de origem, em segundos." },
    out: { type: "number", minimum: 0, description: "Fim no arquivo de origem, em segundos. Para imagem, é a duração." },
    speed: { type: "number", minimum: 0.25, maximum: 4 },
    volume: { type: "number", minimum: 0, maximum: 2, description: "Volume do som original deste clipe." }
  }
};
const trackSchema = {
  type: "object", additionalProperties: false, required: ["media_id", "start"],
  properties: {
    media_id: { type: "string", pattern: HEX },
    role: { type: "string", enum: ["music", "sfx", "voice"] },
    start: { type: "number", minimum: 0, description: "Momento do vídeo final (s) em que o áudio começa." },
    in: { type: "number", minimum: 0 }, out: { type: "number", minimum: 0 },
    volume: { type: "number", minimum: 0, maximum: 2 },
    fade_in: { type: "number", minimum: 0, maximum: 10 }, fade_out: { type: "number", minimum: 0, maximum: 10 }
  }
};
const projectFields = {
  title: { type: "string", maxLength: 120 },
  aspect_ratio: { type: "string", enum: ["9:16", "16:9", "1:1", "4:5"] },
  fps: { type: "integer", enum: [24, 25, 30, 60] },
  fit: { type: "string", enum: ["cover", "contain"] },
  clip_audio: { type: "object", additionalProperties: false, properties: { volume: { type: "number", minimum: 0, maximum: 2 }, muted: { type: "boolean" } } },
  clips: { type: "array", maxItems: LIMITS.clips, items: clipSchema, description: "Trilha de vídeo, em ordem. Substitui a lista inteira." },
  tracks: { type: "array", maxItems: LIMITS.tracks, items: trackSchema, description: "Faixas de música/SFX/voz. Substitui a lista inteira." }
};

export const CUT_MCP_TOOLS = [
  { name: "cut_status", description: "Estado do editor de cortes online do MediaForge (render ffmpeg no servidor, sem worker Windows) e limites.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "cut_list_media", description: "Lista mídias enviadas ao editor de cortes (vídeo, áudio, imagem) com id, duração, resolução e se tem som.",
    inputSchema: { type: "object", additionalProperties: false, properties: { kind: { type: "string", enum: ["video", "audio", "image"] } } } },
  { name: "cut_upload_start", description: "Inicia envio de uma mídia em blocos (MP4/MOV/WEBM/MP3/M4A/WAV/OGG/PNG/JPG). Depois chame cut_upload_chunk em ordem e cut_upload_finish.",
    inputSchema: { type: "object", additionalProperties: false, required: ["filename", "total_bytes"], properties: {
      filename: { type: "string", maxLength: 120 }, total_bytes: { type: "integer", minimum: 16, maximum: LIMITS.uploadBytes },
      sha256: { type: "string", pattern: "^[a-f0-9]{64}$" } } } },
  { name: "cut_upload_chunk", description: "Envia um bloco base64 (até 512 KiB decodificado) no offset exato informado pelo servidor.",
    inputSchema: { type: "object", additionalProperties: false, required: ["upload_id", "offset", "base64"], properties: {
      upload_id: { type: "string", pattern: HEX }, offset: { type: "integer", minimum: 0 }, base64: { type: "string", maxLength: 700000 } } } },
  { name: "cut_upload_finish", description: "Finaliza o envio: confere SHA-256, lê a mídia com ffprobe e gera miniatura. Retorna o media_id.",
    inputSchema: { type: "object", additionalProperties: false, required: ["upload_id"], properties: { upload_id: { type: "string", pattern: HEX } } } },
  { name: "cut_list_projects", description: "Lista projetos do editor de cortes.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "cut_create_project", description: "Cria projeto de cortes (opcionalmente já com a lista de clipes e faixas de áudio). Retorna o link do editor /cortes.",
    inputSchema: { type: "object", additionalProperties: false, properties: projectFields } },
  { name: "cut_get_project", description: "Lê um projeto de cortes completo (clipes, faixas, revisão, duração).",
    inputSchema: { type: "object", additionalProperties: false, required: ["project_id"], properties: { project_id: { type: "string", pattern: HEX } } } },
  { name: "cut_update_project", description: "Edita um projeto de cortes. clips e tracks, quando enviados, substituem a lista inteira (EDL). Use expected_revision para não sobrescrever edição feita no navegador.",
    inputSchema: { type: "object", additionalProperties: false, required: ["project_id"], properties: {
      project_id: { type: "string", pattern: HEX }, expected_revision: { type: "integer", minimum: 1 }, ...projectFields } } },
  { name: "cut_render", description: "Renderiza o projeto em MP4 no próprio servidor com ffmpeg (sem worker Windows). Exige confirm_render=true. Acompanhe com cut_get_render.",
    inputSchema: { type: "object", additionalProperties: false, required: ["project_id", "confirm_render"], properties: {
      project_id: { type: "string", pattern: HEX }, confirm_render: { type: "boolean", const: true } } } },
  { name: "cut_get_render", description: "Estado e progresso de um render de cortes. Quando pronto, traz link de download assinado (30 min).",
    inputSchema: { type: "object", additionalProperties: false, required: ["render_id"], properties: { render_id: { type: "string", pattern: HEX } } } },
  { name: "cut_list_renders", description: "Lista renders de cortes recentes (opcionalmente de um projeto).",
    inputSchema: { type: "object", additionalProperties: false, properties: { project_id: { type: "string", pattern: HEX } } } }
];
export const CUT_MCP_NAMES = new Set(CUT_MCP_TOOLS.map(t => t.name));
export const CUT_MCP_READ_TOOLS = new Set(["cut_status", "cut_list_media", "cut_list_projects", "cut_get_project", "cut_get_render", "cut_list_renders"]);

const editorUrl = id => publicBaseUrl() + "/cortes?project=" + id;
const mapClip = c => ({ mediaId: c.media_id, in: c.in, out: c.out, ...(c.speed !== undefined ? { speed: c.speed } : {}), ...(c.volume !== undefined ? { volume: c.volume } : {}) });
const mapTrack = t => ({ mediaId: t.media_id, role: t.role, start: t.start, in: t.in, out: t.out, volume: t.volume, fadeIn: t.fade_in, fadeOut: t.fade_out });
function patchFrom(args) {
  const patch = {};
  if (args.title !== undefined) patch.title = args.title;
  if (args.aspect_ratio !== undefined) patch.aspectRatio = args.aspect_ratio;
  if (args.fps !== undefined) patch.fps = args.fps;
  if (args.fit !== undefined) patch.fit = args.fit;
  if (args.clip_audio !== undefined) patch.clipAudio = args.clip_audio;
  if (Array.isArray(args.clips)) patch.clips = args.clips.map(mapClip);
  if (Array.isArray(args.tracks)) patch.tracks = args.tracks.map(mapTrack);
  return patch;
}
const projectSummary = p => ({
  projectId: p.id, title: p.title, revision: p.revision, aspectRatio: p.aspectRatio, width: p.width, height: p.height, fps: p.fps, fit: p.fit,
  durationSeconds: p.duration, clipAudio: p.clipAudio, editorUrl: editorUrl(p.id),
  clips: p.clips.map(c => ({ media_id: c.mediaId, in: c.in, out: c.out, ...(c.speed ? { speed: c.speed } : {}), ...(c.volume !== undefined ? { volume: c.volume } : {}) })),
  tracks: p.tracks.map(t => ({ media_id: t.mediaId, role: t.role, start: t.start, in: t.in, out: t.out, volume: t.volume, fade_in: t.fadeIn, fade_out: t.fadeOut }))
});
const mediaSummary = m => ({ media_id: m.id, name: m.name, kind: m.kind, durationSeconds: m.duration, width: m.width, height: m.height, fps: m.fps, hasAudio: m.hasAudio, sizeBytes: m.size });
function renderSummary(r) {
  const v = publicRender(r);
  return { renderId: v.id, projectId: v.projectId, status: v.status, progress: v.progress, stage: v.stage, error: v.error ?? null,
    expectedDurationSeconds: v.expectedDuration, output: v.output ?? null, createdAt: v.createdAt, finishedAt: v.finishedAt ?? null,
    ...(r.status === "completed" ? { download: signedRenderUrl(r.id), editorUrl: editorUrl(r.projectId) } : {}) };
}

export async function executeCutMcp(name, args = {}) {
  switch (name) {
    case "cut_status": return { ok: true, renderer: cutHealth(), limits: LIMITS, editorUrl: publicBaseUrl() + "/cortes" };
    case "cut_list_media": return { ok: true, media: (await listMedia({ kind: args.kind })).map(mediaSummary) };
    case "cut_upload_start": return { ok: true, ...(await startUpload({ filename: args.filename, totalBytes: args.total_bytes, sha256: args.sha256 })), maxChunkBytes: 512 * 1024 };
    case "cut_upload_chunk": {
      const b64 = String(args.base64 || "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw httpError(422, "base64 inválido.", "INVALID_BASE64");
      const bytes = Buffer.from(b64, "base64");
      if (bytes.length > 512 * 1024) throw httpError(413, "Bloco acima de 512 KiB.", "CHUNK_TOO_LARGE");
      return { ok: true, ...(await appendUploadChunk(args.upload_id, args.offset, bytes)) };
    }
    case "cut_upload_finish": return { ok: true, media: mediaSummary(await finishUpload(args.upload_id)) };
    case "cut_list_projects": return { ok: true, projects: (await listProjects()).map(p => ({ projectId: p.id, title: p.title, durationSeconds: p.duration, revision: p.revision, updatedAt: p.updatedAt, editorUrl: editorUrl(p.id) })) };
    case "cut_create_project": {
      const patch = patchFrom(args);
      const p = await createProject({ title: patch.title, aspectRatio: patch.aspectRatio, fps: patch.fps, clips: patch.clips, tracks: patch.tracks });
      const extra = {};
      if (patch.fit) extra.fit = patch.fit;
      if (patch.clipAudio) extra.clipAudio = patch.clipAudio;
      return { ok: true, project: projectSummary(Object.keys(extra).length ? await updateProject(p.id, extra, p.revision) : p) };
    }
    case "cut_get_project": return { ok: true, project: projectSummary(await getProject(args.project_id)) };
    case "cut_update_project": return { ok: true, project: projectSummary(await updateProject(args.project_id, patchFrom(args), args.expected_revision)) };
    case "cut_render": {
      if (args.confirm_render !== true) throw httpError(428, "Confirme com confirm_render=true.", "RENDER_CONFIRMATION_REQUIRED");
      const r = await requestRender(args.project_id, { requestedBy: "mcp" });
      return { ok: true, renderId: r.id, status: r.status, expectedDurationSeconds: r.expectedDuration, next: "Chame cut_get_render com este renderId até status=completed." };
    }
    case "cut_get_render": return { ok: true, render: renderSummary(await getRender(args.render_id)) };
    case "cut_list_renders": return { ok: true, renders: (await listRenders({ projectId: args.project_id, limit: 20 })).map(renderSummary) };
    default: throw httpError(404, "Ferramenta desconhecida.", "UNKNOWN_TOOL");
  }
}

