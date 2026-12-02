// MCP tools for MediaForge Cortes. Exposed by the MediaForge /mcp endpoint and,
// through the shared catalog, by the Unific/Browser connector.
import {
  startUpload, appendUploadChunk, finishUpload, listMedia, listProjects,
  createProject, getProject, updateProject, getRender, listRenders, httpError, LIMITS
} from "./cut-store.mjs";
import { requestRender, publicRender, signedRenderUrl, publicBaseUrl } from "./cut-render.mjs";
import { cutHealth } from "./cut-http.mjs";
import { startCaptionJob, getCaptionJob } from "./cut-captions.mjs";
import { detectBeats } from "./cut-beats.mjs";
import { getMedia, mediaFilePath } from "./cut-store.mjs";

const HEX = "^[a-f0-9]{32}$";
const clipSchema = {
  type: "object", additionalProperties: false, required: ["media_id"],
  properties: {
    media_id: { type: "string", pattern: HEX },
    in: { type: "number", minimum: 0, description: "Início no arquivo de origem, em segundos." },
    out: { type: "number", minimum: 0, description: "Fim no arquivo de origem, em segundos. Para imagem, é a duração." },
    speed: { type: "number", minimum: 0.25, maximum: 4 },
    volume: { type: "number", minimum: 0, maximum: 2, description: "Volume do som original deste clipe." },
    filter: { type: "string", enum: ["none", "vivid", "warm", "cool", "bw", "vintage", "cinema", "fade"], description: "Filtro de cor." },
    adjust: { type: "object", additionalProperties: false, properties: {
      brightness: { type: "number", minimum: -0.5, maximum: 0.5 }, contrast: { type: "number", minimum: 0.3, maximum: 2 }, saturation: { type: "number", minimum: 0, maximum: 3 } } },
    transition: { type: "string", enum: ["cut", "dip-black", "dip-white", "flash"], description: "Transição de ENTRADA neste clipe (vinda do clipe anterior)." },
    transition_duration: { type: "number", minimum: 0.05, maximum: 1 },
    cam: { type: "array", maxItems: 40, description: "Keyframes de câmera (t em s desde o início do clipe na timeline). zoom ≥ 1; x/y = pan em fração do quadro; rotation em graus.",
      items: { type: "object", additionalProperties: false, required: ["t"], properties: { t: { type: "number", minimum: 0 }, zoom: { type: "number", minimum: 1, maximum: 5 },
        x: { type: "number", minimum: -0.5, maximum: 0.5 }, y: { type: "number", minimum: -0.5, maximum: 0.5 }, rotation: { type: "number", minimum: -45, maximum: 45 },
        ease: { type: "string", enum: ["linear", "in", "out", "inout"] } } } },
    shake: { type: "number", minimum: 0, maximum: 1, description: "Tremida de câmera na mão." },
    motion_blur: { type: "boolean" }
  }
};
const ANIM_ENUM = ["none", "fade", "slide-up", "slide-down", "slide-left", "slide-right", "pop", "typewriter"];
const overlaySchema = {
  type: "object", additionalProperties: false, required: ["type"],
  properties: {
    type: { type: "string", enum: ["text", "image", "caption"] },
    start: { type: "number", minimum: 0 }, end: { type: "number", minimum: 0 },
    x: { type: "number", description: "Centro horizontal, 0–1 da largura." }, y: { type: "number", description: "Centro vertical, 0–1 da altura." },
    opacity: { type: "number", minimum: 0, maximum: 1 },
    anim_in: { type: "string", enum: ANIM_ENUM }, anim_out: { type: "string", enum: ANIM_ENUM.filter(a => a !== "typewriter") },
    text: { type: "string", maxLength: 300 },
    font: { type: "string", enum: ["anton", "bebas", "poppins", "poppinsblack", "archivo", "pacifico"] },
    size: { type: "number", minimum: 0.015, maximum: 0.3, description: "Tamanho da fonte em fração da altura do vídeo (0.06 ≈ título)." },
    color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, stroke: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
    stroke_width: { type: "number", minimum: 0, maximum: 0.3 }, shadow: { type: "boolean" },
    box: { type: "boolean" }, box_color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
    uppercase: { type: "boolean" }, align: { type: "string", enum: ["left", "center", "right"] },
    media_id: { type: "string", pattern: HEX, description: "Imagem (type=image)." },
    width: { type: "number", minimum: 0.02, maximum: 2, description: "Largura da imagem em fração da largura do vídeo." },
    glow_color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, glow_size: { type: "number", minimum: 0, maximum: 1 },
    kf: { type: "array", maxItems: 40, description: "Keyframes (t em s desde o início da camada). Cada um define só o que muda.",
      items: { type: "object", additionalProperties: false, required: ["t"], properties: { t: { type: "number", minimum: 0 }, x: { type: "number" }, y: { type: "number" },
        scale: { type: "number", minimum: 0.05, maximum: 10 }, rotation: { type: "number" }, opacity: { type: "number", minimum: 0, maximum: 1 }, ease: { type: "string", enum: ["linear", "in", "out", "inout"] } } } },
    words: { type: "array", maxItems: 3000, description: "type=caption: palavras com tempo absoluto [{w,s,e}].",
      items: { type: "object", additionalProperties: false, required: ["w", "s", "e"], properties: { w: { type: "string" }, s: { type: "number" }, e: { type: "number" } } } },
    highlight: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
    group: { type: "integer", minimum: 1, maximum: 8, description: "Palavras por bloco de legenda." },
    mode: { type: "string", enum: ["highlight", "pop", "word", "karaoke"] }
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
  tracks: { type: "array", maxItems: LIMITS.tracks, items: trackSchema, description: "Faixas de música/SFX/voz. Substitui a lista inteira." },
  overlays: { type: "array", maxItems: LIMITS.overlays, items: overlaySchema, description: "Camadas de texto e imagem por cima do vídeo. Substitui a lista inteira." }
};

export const CUT_MCP_TOOLS = [
  { name: "cut_status", description: "Estado do editor de cortes online do MediaForge (render ffmpeg no servidor, sem worker Windows) e limites.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "cut_list_media", description: "Lista mídias do editor (vídeo, áudio, imagem) com id, duração, resolução e se tem som. Itens library=true são a biblioteca de SFX pronta (whoosh, pop, ding, boom, riser…).",
    inputSchema: { type: "object", additionalProperties: false, properties: { kind: { type: "string", enum: ["video", "audio", "image"] }, project_id: { type: "string", pattern: HEX, description: "Só a mídia deste projeto (mais a biblioteca de SFX)." } } } },
  { name: "cut_upload_start", description: "Inicia envio de uma mídia em blocos (MP4/MOV/WEBM/MP3/M4A/WAV/OGG/PNG/JPG). Depois chame cut_upload_chunk em ordem e cut_upload_finish.",
    inputSchema: { type: "object", additionalProperties: false, required: ["filename", "total_bytes"], properties: {
      filename: { type: "string", maxLength: 120 }, total_bytes: { type: "integer", minimum: 16, maximum: LIMITS.uploadBytes },
      sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, project_id: { type: "string", pattern: HEX, description: "Projeto dono da mídia." } } } },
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
  { name: "cut_auto_captions", description: "Transcreve a fala da timeline (som dos clipes + faixas de voz) no servidor (Whisper) e, com apply=true, adiciona uma camada de legenda dinâmica palavra por palavra. Acompanhe com cut_get_captions_job.",
    inputSchema: { type: "object", additionalProperties: false, required: ["project_id"], properties: {
      project_id: { type: "string", pattern: HEX }, apply: { type: "boolean" },
      style: { type: "object", additionalProperties: false, properties: {
        font: { type: "string", enum: ["anton", "bebas", "poppins", "poppinsblack", "archivo", "pacifico"] }, size: { type: "number", minimum: 0.015, maximum: 0.3 },
        color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, highlight: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
        group: { type: "integer", minimum: 1, maximum: 8 }, mode: { type: "string", enum: ["highlight", "pop", "word", "karaoke"] }, y: { type: "number" },
        glow_size: { type: "number", minimum: 0, maximum: 1 } } } } } },
  { name: "cut_get_captions_job", description: "Estado da transcrição automática; quando pronta, traz as palavras com tempo.",
    inputSchema: { type: "object", additionalProperties: false, required: ["job_id"], properties: { job_id: { type: "string", pattern: HEX } } } },
  { name: "cut_detect_beats", description: "Detecta BPM e as batidas de uma música (media_id) para cortar no ritmo.",
    inputSchema: { type: "object", additionalProperties: false, required: ["media_id"], properties: { media_id: { type: "string", pattern: HEX } } } },
  { name: "cut_list_renders", description: "Lista renders de cortes recentes (opcionalmente de um projeto).",
    inputSchema: { type: "object", additionalProperties: false, properties: { project_id: { type: "string", pattern: HEX } } } }
];
export const CUT_MCP_NAMES = new Set(CUT_MCP_TOOLS.map(t => t.name));
export const CUT_MCP_READ_TOOLS = new Set(["cut_status", "cut_list_media", "cut_list_projects", "cut_get_project", "cut_get_render", "cut_list_renders", "cut_get_captions_job", "cut_detect_beats"]);

const editorUrl = id => publicBaseUrl() + "/cortes?project=" + id;
const mapClip = c => ({ mediaId: c.media_id, in: c.in, out: c.out, ...(c.speed !== undefined ? { speed: c.speed } : {}), ...(c.volume !== undefined ? { volume: c.volume } : {}),
  ...(c.filter ? { filter: c.filter } : {}), ...(c.adjust ? { adjust: c.adjust } : {}),
  ...(c.transition ? { transition: c.transition, transitionDuration: c.transition_duration } : {}),
  ...(c.cam ? { cam: c.cam } : {}), ...(c.shake ? { shake: c.shake } : {}), ...(c.motion_blur ? { motionBlur: true } : {}) });
const mapOverlay = o => ({ type: o.type, start: o.start, end: o.end, x: o.x, y: o.y, opacity: o.opacity, animIn: o.anim_in, animOut: o.anim_out,
  text: o.text, font: o.font, size: o.size, color: o.color?.toLowerCase(), stroke: o.stroke?.toLowerCase(), strokeWidth: o.stroke_width, shadow: o.shadow,
  box: o.box, boxColor: o.box_color?.toLowerCase(), uppercase: o.uppercase, align: o.align, mediaId: o.media_id, width: o.width,
  glowColor: o.glow_color?.toLowerCase(), glowSize: o.glow_size, kf: o.kf, words: o.words, highlight: o.highlight?.toLowerCase(), group: o.group, mode: o.mode });
const unmapOverlay = o => ({ type: o.type, start: o.start, end: o.end, x: o.x, y: o.y, opacity: o.opacity, anim_in: o.animIn, anim_out: o.animOut,
  ...(o.kf ? { kf: o.kf } : {}),
  ...(o.type === "caption" ? { words: o.words, font: o.font, size: o.size, color: o.color, highlight: o.highlight, stroke: o.stroke, stroke_width: o.strokeWidth,
    glow_color: o.glowColor, glow_size: o.glowSize, group: o.group, mode: o.mode, uppercase: o.uppercase } :
  o.type === "text" ? { glow_color: o.glowColor, glow_size: o.glowSize, text: o.text, font: o.font, size: o.size, color: o.color, stroke: o.stroke, stroke_width: o.strokeWidth, shadow: o.shadow, box: o.box, box_color: o.boxColor, uppercase: o.uppercase, align: o.align }
    : { media_id: o.mediaId, width: o.width }) });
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
  if (Array.isArray(args.overlays)) patch.overlays = args.overlays.map(mapOverlay);
  return patch;
}
const projectSummary = p => ({
  projectId: p.id, title: p.title, revision: p.revision, aspectRatio: p.aspectRatio, width: p.width, height: p.height, fps: p.fps, fit: p.fit,
  durationSeconds: p.duration, clipAudio: p.clipAudio, editorUrl: editorUrl(p.id),
  clips: p.clips.map(c => ({ media_id: c.mediaId, in: c.in, out: c.out, ...(c.speed ? { speed: c.speed } : {}), ...(c.volume !== undefined ? { volume: c.volume } : {}),
    ...(c.filter ? { filter: c.filter } : {}), ...(c.adjust ? { adjust: c.adjust } : {}), ...(c.transition ? { transition: c.transition, transition_duration: c.transitionDuration } : {}),
    ...(c.cam ? { cam: c.cam } : {}), ...(c.shake ? { shake: c.shake } : {}), ...(c.motionBlur ? { motion_blur: true } : {}) })),
  overlays: (p.overlays || []).map(unmapOverlay),
  tracks: p.tracks.map(t => ({ media_id: t.mediaId, role: t.role, start: t.start, in: t.in, out: t.out, volume: t.volume, fade_in: t.fadeIn, fade_out: t.fadeOut }))
});
const mediaSummary = m => ({ media_id: m.id, name: m.name, kind: m.kind, ...(m.library ? { library: true } : {}), durationSeconds: m.duration, width: m.width, height: m.height, fps: m.fps, hasAudio: m.hasAudio, sizeBytes: m.size });
function renderSummary(r) {
  const v = publicRender(r);
  return { renderId: v.id, projectId: v.projectId, status: v.status, progress: v.progress, stage: v.stage, error: v.error ?? null,
    expectedDurationSeconds: v.expectedDuration, output: v.output ?? null, createdAt: v.createdAt, finishedAt: v.finishedAt ?? null,
    ...(r.status === "completed" ? { download: signedRenderUrl(r.id), editorUrl: editorUrl(r.projectId) } : {}) };
}

export async function executeCutMcp(name, args = {}) {
  switch (name) {
    case "cut_status": return { ok: true, renderer: cutHealth(), limits: LIMITS, editorUrl: publicBaseUrl() + "/cortes" };
    case "cut_list_media": return { ok: true, media: (await listMedia({ kind: args.kind, projectId: args.project_id })).map(mediaSummary) };
    case "cut_upload_start": return { ok: true, ...(await startUpload({ filename: args.filename, totalBytes: args.total_bytes, sha256: args.sha256, projectId: args.project_id })), maxChunkBytes: 512 * 1024 };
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
      const p = await createProject({ title: patch.title, aspectRatio: patch.aspectRatio, fps: patch.fps, clips: patch.clips, tracks: patch.tracks, overlays: patch.overlays });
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
    case "cut_auto_captions": {
      const st = args.style || {};
      const job = await startCaptionJob(args.project_id, { onDone: async j => {
        if (args.apply === false || j.status !== "completed" || !j.words?.length) return;
        const p = await getProject(args.project_id);
        const cap = { type: "caption", words: j.words, font: st.font, size: st.size, color: st.color, highlight: st.highlight, group: st.group, mode: st.mode, y: st.y, glowSize: st.glow_size };
        await updateProject(p.id, { overlays: [...(p.overlays || []), cap] }).catch(e => { j.error = "Legendas prontas, mas não entraram no projeto: " + e.message; });
        j.applied = !j.error;
      } });
      return { ok: true, jobId: job.id, status: job.status, next: "Chame cut_get_captions_job até status=completed." };
    }
    case "cut_get_captions_job": { const j = getCaptionJob(args.job_id); return { ok: true, job: { id: j.id, status: j.status, stage: j.stage, progress: j.progress, error: j.error, applied: j.applied ?? false, words: j.status === "completed" ? j.words : undefined } }; }
    case "cut_detect_beats": { const m = await getMedia(args.media_id); const r = await detectBeats(mediaFilePath(m)); return { ok: true, bpm: r.bpm, confidence: r.confidence, beatTimes: r.beatTimes }; }
    case "cut_list_renders": return { ok: true, renders: (await listRenders({ projectId: args.project_id, limit: 20 })).map(renderSummary) };
    default: throw httpError(404, "Ferramenta desconhecida.", "UNKNOWN_TOOL");
  }
}

