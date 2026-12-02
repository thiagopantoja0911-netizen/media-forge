// ffmpeg/ffprobe helpers for MediaForge Cortes. Uses the bundled static
// binaries (same resolution order as Frame Lab) so it runs on Hostinger.
import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "@derhuerst/ffprobe-static";
import { resolveFrameLabMediaBinaries } from "../../frame-lab/media-binaries.mjs";

let binaries = null;
export function mediaBinaries() {
  if (!binaries) binaries = resolveFrameLabMediaBinaries({ ffmpegStatic, ffprobeStatic });
  return binaries;
}
export function ffmpegAvailable() {
  const b = mediaBinaries();
  return Boolean(b.ffmpegPath && b.ffprobePath);
}

function run(bin, args, { timeoutMs = 60_000, onStdout, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (!bin) return reject(Object.assign(new Error("ffmpeg/ffprobe indisponível no servidor."), { code: "FFMPEG_MISSING" }));
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    const timer = timeoutMs ? setTimeout(() => child.kill("SIGKILL"), timeoutMs) : null;
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener?.("abort", abort, { once: true });
    child.stdout.on("data", d => { const s = d.toString(); if (onStdout) onStdout(s); else if (out.length < 4e6) out += s; });
    child.stderr.on("data", d => { err += d.toString(); if (err.length > 64_000) err = err.slice(-32_000); });
    child.on("error", e => { if (timer) clearTimeout(timer); reject(e); });
    child.on("close", (code, sig) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
      if (signal?.aborted) return reject(Object.assign(new Error("Render cancelado."), { code: "CANCELED" }));
      if (code === 0) return resolve({ stdout: out, stderr: err });
      const tail = err.trim().split("\n").slice(-6).join("\n");
      reject(Object.assign(new Error("ffmpeg falhou (" + (sig || code) + "): " + tail), { code: "FFMPEG_FAILED", stderr: err }));
    });
  });
}

function parseRate(value) {
  const m = /^(\d+)(?:\/(\d+))?$/.exec(String(value || ""));
  if (!m) return null;
  const n = Number(m[1]), d = Number(m[2] || 1);
  return d > 0 && n > 0 ? Math.round((n / d) * 1000) / 1000 : null;
}

export async function probeMedia(path) {
  const { stdout } = await run(mediaBinaries().ffprobePath,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], { timeoutMs: 30_000 });
  const data = JSON.parse(stdout || "{}");
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find(s => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  const audio = streams.find(s => s.codec_type === "audio");
  const duration = Number(data.format?.duration ?? video?.duration ?? audio?.duration ?? 0);
  let rotation = 0;
  const side = video?.side_data_list?.find(s => s.rotation !== undefined);
  if (side) rotation = Number(side.rotation) || 0;
  else if (video?.tags?.rotate) rotation = -Number(video.tags.rotate) || 0;
  let width = video ? Number(video.width) : null, height = video ? Number(video.height) : null;
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  return {
    duration: Number.isFinite(duration) ? duration : 0,
    hasVideo: Boolean(video), hasAudio: Boolean(audio),
    width, height, rotation,
    fps: video ? parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate) : null
  };
}

export async function makeThumbnail(input, output, record) {
  const ffmpeg = mediaBinaries().ffmpegPath;
  if (record.kind === "audio") {
    await run(ffmpeg, ["-v", "error", "-y", "-threads", "1", "-filter_complex_threads", "1", "-i", input, "-filter_complex",
      "aformat=channel_layouts=mono,showwavespic=s=480x72:colors=#38bdf8", "-frames:v", "1", output], { timeoutMs: 60_000 });
    return true;
  }
  const at = record.kind === "video" ? Math.min(1, Math.max(0, (record.duration || 0) * 0.25)) : 0;
  await run(ffmpeg, ["-v", "error", "-y", "-threads", "1", "-filter_threads", "1", ...(record.kind === "video" ? ["-ss", String(at)] : []), "-i", input,
    "-frames:v", "1", "-vf", "scale=240:-2:flags=bilinear", output], { timeoutMs: 60_000 });
  return true;
}

// Runs ffmpeg with -progress on stdout; onTime(seconds) is called as encoding advances.
export function runFfmpeg(args, { onTime, signal, timeoutMs = 30 * 60_000 } = {}) {
  let buffer = "";
  return run(mediaBinaries().ffmpegPath, ["-hide_banner", "-nostdin", "-filter_threads", "1", "-filter_complex_threads", "1", "-progress", "pipe:1", "-nostats", ...args], {
    timeoutMs, signal,
    onStdout: chunk => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m && onTime) onTime(Number(m[1]) / 1e6);
      }
    }
  });
}
