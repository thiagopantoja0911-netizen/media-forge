// Automatic captions for MediaForge Cortes, transcribed on the server.
// Speech audio of the timeline (clip sound + voice tracks) is mixed to 16 kHz
// mono, split by Silero VAD and transcribed with Whisper (sherpa-onnx, one
// thread). Whisper gives no word times here, so each phrase's words are spread
// across its VAD span by character weight: good enough for fast captions.
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { cutRoot, getMedia, getProject, mediaFilePath, newId, httpError } from "./cut-store.mjs";
import { runFfmpeg } from "./cut-media-tools.mjs";

const require = createRequire(import.meta.url);
const RELEASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/";
const MODEL = process.env.CUT_WHISPER_MODEL === "tiny" ? "tiny" : process.env.CUT_WHISPER_MODEL === "small" ? "small" : "base";
const modelDir = () => join(cutRoot(), "models");
const fmt = n => (Math.round(n * 1e6) / 1e6).toString();

let sherpa;
function loadSherpa() {
  if (sherpa !== undefined) return sherpa;
  try { sherpa = require("sherpa-onnx-node"); } catch { sherpa = null; }
  return sherpa;
}
export function captionEngineStatus() {
  const dir = modelDir();
  return { available: Boolean(loadSherpa()), model: "whisper-" + MODEL,
    downloaded: existsSync(join(dir, MODEL + "-encoder.int8.onnx")) && existsSync(join(dir, "silero_vad.onnx")) };
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error("download " + res.status + " " + url);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest + ".part"));
  await rename(dest + ".part", dest);
}

let modelPromise = null;
function ensureModels(onStage) {
  if (!modelPromise) modelPromise = (async () => {
    const dir = modelDir();
    await mkdir(dir, { recursive: true });
    if (!existsSync(join(dir, "silero_vad.onnx"))) { onStage?.("Baixando detector de voz"); await download(RELEASE + "silero_vad.onnx", join(dir, "silero_vad.onnx")); }
    const files = [MODEL + "-encoder.int8.onnx", MODEL + "-decoder.int8.onnx", MODEL + "-tokens.txt"];
    if (files.every(f => existsSync(join(dir, f)))) return dir;
    onStage?.("Baixando modelo de transcrição (só na primeira vez)");
    const res = await fetch(RELEASE + "sherpa-onnx-whisper-" + MODEL + ".tar.bz2", { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error("download do modelo falhou (" + res.status + ")");
    const tar = spawn("tar", ["-xjf", "-", "-C", dir, "--strip-components=1", ...files.map(f => "sherpa-onnx-whisper-" + MODEL + "/" + f)], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    tar.stderr.on("data", c => { err = (err + c).slice(-1000); });
    const done = new Promise((resolve, reject) => tar.on("close", code => code === 0 ? resolve() : reject(new Error("tar falhou: " + err))));
    await pipeline(Readable.fromWeb(res.body), tar.stdin);
    await done;
    if (!files.every(f => existsSync(join(dir, f)))) throw new Error("modelo incompleto");
    return dir;
  })().catch(e => { modelPromise = null; throw e; });
  return modelPromise;
}

// Pure: one ffmpeg call per clip (shared hosting caps threads per account, so
// never open many inputs at once). Each step writes 16 kHz mono PCM of the
// exact clip length; steps are concatenated and voice tracks mixed after.
export function speechSteps(project, mediaById, work) {
  const steps = [], parts = [];
  let cursor = 0;
  project.clips.forEach((c, i) => {
    const m = mediaById.get(c.mediaId);
    const speed = c.speed || 1;
    const len = (c.out - c.in) / speed;
    const out = join(work, "sp-" + String(i).padStart(4, "0") + ".wav");
    const samples = Math.max(1, Math.round(len * 16000));
    if (m?.kind === "video" && m.hasAudio && !project.clipAudio.muted) {
      const tempo = [];
      let s = speed; while (s > 2) { tempo.push("atempo=2"); s /= 2; } while (s < 0.5) { tempo.push("atempo=0.5"); s /= 0.5; } if (Math.abs(s - 1) > 1e-6) tempo.push("atempo=" + fmt(s));
      steps.push(["-y", "-v", "error", "-threads", "1", "-ss", fmt(c.in), "-t", fmt(c.out - c.in + 0.05), "-i", mediaFilePath(m),
        "-vn", "-af", ["aresample=16000", "aformat=channel_layouts=mono", ...tempo, "apad", "atrim=end_sample=" + samples].join(","), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", out]);
    } else {
      steps.push(["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-af", "atrim=end_sample=" + samples, "-c:a", "pcm_s16le", out]);
    }
    parts.push(out);
    cursor += len;
  });
  const voices = project.tracks.filter(t => t.role === "voice" && mediaById.get(t.mediaId));
  return { steps, parts, voices, duration: cursor };
}

async function buildSpeechWav(project, mediaById, work) {
  const { steps, parts, voices, duration } = speechSteps(project, mediaById, work);
  for (const args of steps) await runFfmpeg(args, { timeoutMs: 5 * 60_000 });
  let current = join(work, "speech-0.wav");
  if (parts.length) {
    const list = join(work, "sp-list.txt");
    await writeFile(list, parts.map(p => "file '" + p.replace(/'/g, "'\\''") + "'").join("\n") + "\n");
    await runFfmpeg(["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", current], { timeoutMs: 5 * 60_000 });
  } else {
    await runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", fmt(Math.max(0.1, ...voices.map(v => v.start + v.out - v.in))), "-c:a", "pcm_s16le", current]);
  }
  // voice tracks, a few at a time
  for (let k = 0; k < voices.length; k += 4) {
    const batch = voices.slice(k, k + 4);
    const args = ["-y", "-v", "error", "-threads", "1", "-i", current];
    const chains = [], labels = ["[0:a]"];
    batch.forEach((t, i) => {
      args.push("-threads", "1", "-ss", fmt(t.in), "-t", fmt(t.out - t.in), "-i", mediaFilePath(mediaById.get(t.mediaId)));
      chains.push("[" + (i + 1) + ":a]aresample=16000,aformat=channel_layouts=mono,adelay=delays=" + Math.round(t.start * 1000) + ":all=1[v" + i + "]");
      labels.push("[v" + i + "]");
    });
    chains.push(labels.join("") + "amix=inputs=" + labels.length + ":duration=" + (parts.length ? "first" : "longest") + ":normalize=0[out]");
    const next = join(work, "speech-" + (k + 1) + ".wav");
    args.push("-filter_complex", chains.join(";"), "-map", "[out]", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", next);
    await runFfmpeg(args, { timeoutMs: 5 * 60_000 });
    current = next;
  }
  return { wav: current, duration };
}

// Spreads a phrase's words over [start, end] by character weight.
export function spreadWords(text, start, end) {
  const words = String(text).replace(/\[[^\]]*\]|\([^)]*\)/g, " ").split(/\s+/).map(w => w.trim()).filter(w => w && /[\p{L}\p{N}]/u.test(w));
  if (!words.length) return [];
  const weights = words.map(w => Math.max(2, w.replace(/[^\p{L}\p{N}]/gu, "").length) + 1);
  const total = weights.reduce((a, b) => a + b, 0);
  const span = Math.max(0.1, end - start);
  let t = start;
  return words.map((w, i) => {
    const d = span * weights[i] / total;
    const out = { w, s: Math.round(t * 1000) / 1000, e: Math.round((t + d) * 1000) / 1000 };
    t += d;
    return out;
  });
}

const jobs = new Map();
export function getCaptionJob(id) {
  const j = jobs.get(id);
  if (!j) throw httpError(404, "Tarefa de legenda não encontrada.", "JOB_NOT_FOUND");
  return j;
}

export async function startCaptionJob(projectId, { language = "pt", onDone } = {}) {
  if (!loadSherpa()) throw httpError(503, "Transcrição indisponível no servidor (sherpa-onnx não instalado).", "ASR_UNAVAILABLE");
  const project = await getProject(projectId);
  if (!project.clips.length && !project.tracks.some(t => t.role === "voice")) throw httpError(422, "Nada para transcrever: adicione clipes com som ou uma faixa de voz.", "NO_SPEECH_SOURCE");
  const job = { id: newId(), projectId, status: "running", stage: "Preparando", progress: 2, words: null, error: null, createdAt: new Date().toISOString() };
  jobs.set(job.id, job);
  for (const [id, j] of jobs) if (Date.now() - Date.parse(j.createdAt) > 6 * 3600e3) jobs.delete(id);
  runCaptionJob(job, project, language).then(() => onDone?.(job)).catch(() => {});
  return job;
}

async function runCaptionJob(job, project, language) {
  const work = join(cutRoot(), "asr-" + job.id);
  try {
    await mkdir(work, { recursive: true });
    const dir = await ensureModels(stage => { job.stage = stage; job.progress = 5; });
    job.stage = "Extraindo o áudio"; job.progress = 15;
    const mediaById = new Map();
    for (const id of new Set([...project.clips.map(c => c.mediaId), ...project.tracks.map(t => t.mediaId)])) mediaById.set(id, await getMedia(id));
    const { wav } = await buildSpeechWav(project, mediaById, work);
    const pcmBuf = await readFile(wav);
    const pcm = new Float32Array(Math.floor((pcmBuf.length - 44) / 2));
    for (let i = 0; i < pcm.length; i++) pcm[i] = pcmBuf.readInt16LE(44 + i * 2) / 32768;
    job.stage = "Detectando falas"; job.progress = 25;
    const S = loadSherpa();
    const vad = new S.Vad({ sileroVad: { model: join(dir, "silero_vad.onnx"), threshold: 0.45, minSilenceDuration: 0.3, minSpeechDuration: 0.2, maxSpeechDuration: 12, windowSize: 512 },
      sampleRate: 16000, numThreads: 1, debug: false }, 60);
    const segments = [];
    for (let i = 0; i + 512 <= pcm.length; i += 512) {
      vad.acceptWaveform(pcm.subarray(i, i + 512));
      while (!vad.isEmpty()) { const seg = vad.front(); segments.push({ start: seg.start / 16000, samples: seg.samples }); vad.pop(); }
    }
    vad.flush();
    while (!vad.isEmpty()) { const seg = vad.front(); segments.push({ start: seg.start / 16000, samples: seg.samples }); vad.pop(); }
    const rec = new S.OfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: { whisper: { encoder: join(dir, MODEL + "-encoder.int8.onnx"), decoder: join(dir, MODEL + "-decoder.int8.onnx"), language, task: "transcribe", tailPaddings: 2000 },
        tokens: join(dir, MODEL + "-tokens.txt"), numThreads: 1, provider: "cpu", debug: 0 } });
    const words = [];
    for (const [k, seg] of segments.entries()) {
      job.stage = "Transcrevendo " + (k + 1) + "/" + segments.length;
      job.progress = 30 + Math.round(65 * k / Math.max(1, segments.length));
      const stream = rec.createStream();
      stream.acceptWaveform({ sampleRate: 16000, samples: seg.samples });
      rec.decode(stream);
      const text = rec.getResult(stream).text || "";
      const end = seg.start + seg.samples.length / 16000;
      words.push(...spreadWords(text, seg.start + 0.03, end - 0.05));
      await new Promise(r => setImmediate(r));
    }
    job.words = words;
    job.status = "completed"; job.stage = words.length ? "Pronto" : "Nenhuma fala encontrada"; job.progress = 100;
  } catch (error) {
    job.status = "failed"; job.stage = "Falhou"; job.error = String(error.message || error).slice(0, 500);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}
