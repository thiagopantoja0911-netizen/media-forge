// Built-in sound-effects library for MediaForge Cortes. Every effect is
// synthesized with ffmpeg on the server (no third-party audio, no licensing),
// imported once into the media store and flagged library:true.
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runFfmpeg } from "./cut-media-tools.mjs";
import { cutRoot, importGeneratedMedia } from "./cut-store.mjs";

const LIB_VERSION = 1;
const SR = 48000;
// name, seconds, lavfi source, extra audio filters
export const SFX_RECIPES = [
  ["Whoosh", 0.7, "anoisesrc=color=pink:amplitude=0.9:duration=0.7", "bandpass=f=1200:width_type=o:w=2,afade=t=in:d=0.35:curve=exp,afade=t=out:st=0.35:d=0.35,volume=2.2"],
  ["Whoosh rápido", 0.35, "anoisesrc=color=pink:amplitude=0.9:duration=0.35", "bandpass=f=1800:width_type=o:w=2,afade=t=in:d=0.15,afade=t=out:st=0.15:d=0.2,volume=2.2"],
  ["Swipe", 0.25, "anoisesrc=color=white:amplitude=0.6:duration=0.25", "highpass=f=2500,afade=t=in:d=0.08,afade=t=out:st=0.08:d=0.17,volume=1.6"],
  ["Pop", 0.14, "aevalsrc='0.9*sin(2*PI*(950-3000*t)*t)*exp(-28*t)':d=0.14:s=" + SR, ""],
  ["Pop grave", 0.2, "aevalsrc='0.9*sin(2*PI*(420-900*t)*t)*exp(-20*t)':d=0.2:s=" + SR, ""],
  ["Clique", 0.04, "aevalsrc='(random(0)*2-1)*exp(-260*t)':d=0.04:s=" + SR, "highpass=f=1500,volume=1.5"],
  ["Tick", 0.06, "aevalsrc='0.7*sin(2*PI*2200*t)*exp(-70*t)':d=0.06:s=" + SR, ""],
  ["Ding", 1.3, "aevalsrc='0.45*sin(2*PI*1320*t)*exp(-3.5*t)+0.25*sin(2*PI*2640*t)*exp(-6*t)+0.1*sin(2*PI*3960*t)*exp(-9*t)':d=1.3:s=" + SR, ""],
  ["Brilho", 0.9, "aevalsrc='0.2*sin(2*PI*2093*t)*exp(-6*t)+0.2*sin(2*PI*2637*(t-0.08))*exp(-6*(t-0.08))*gte(t,0.08)+0.2*sin(2*PI*3136*(t-0.16))*exp(-6*(t-0.16))*gte(t,0.16)':d=0.9:s=" + SR, ""],
  ["Notificação", 0.5, "aevalsrc='0.4*sin(2*PI*880*t)*exp(-8*t)*lt(t,0.18)+0.4*sin(2*PI*1320*(t-0.15))*exp(-8*(t-0.15))*gte(t,0.15)':d=0.5:s=" + SR, ""],
  ["Boom", 1.4, "aevalsrc='0.95*sin(2*PI*(70-35*t)*t)*exp(-2.6*t)':d=1.4:s=" + SR, "lowpass=f=300,volume=1.4"],
  ["Impacto", 0.6, "aevalsrc='0.8*sin(2*PI*(120-80*t)*t)*exp(-7*t)+0.35*(random(0)*2-1)*exp(-25*t)':d=0.6:s=" + SR, "lowpass=f=2500,volume=1.3"],
  ["Riser", 2.0, "aevalsrc='0.35*sin(2*PI*(220*t+500*t*t))*(t/2)+0.15*(random(0)*2-1)*(t/2)':d=2:s=" + SR, "highpass=f=150,afade=t=out:st=1.9:d=0.1"],
  ["Câmera (clique)", 0.25, "aevalsrc='(random(0)*2-1)*(exp(-200*t)+0.7*exp(-200*(t-0.12))*gte(t,0.12))':d=0.25:s=" + SR, "bandpass=f=3000:width_type=o:w=3,volume=1.6"],
  ["Digitação", 0.9, "aevalsrc='(random(0)*2-1)*exp(-400*mod(t,0.11))*lt(mod(t,0.11),0.03)':d=0.9:s=" + SR, "bandpass=f=3500:width_type=o:w=2,volume=1.4"],
  ["Moeda", 0.5, "aevalsrc='0.35*sin(2*PI*1975*t)*lt(t,0.08)+0.35*sin(2*PI*2637*t)*gte(t,0.08)*exp(-6*(t-0.08))':d=0.5:s=" + SR, ""]
];

let running = null;
export function ensureSfxLibrary() {
  if (!running) running = buildLibrary().catch(error => { running = null; console.error("[cut-sfx]", error?.message || error); });
  return running;
}

async function buildLibrary() {
  const marker = join(cutRoot(), "sfx-library.json");
  try { if (JSON.parse(await readFile(marker, "utf8")).version === LIB_VERSION) return; } catch {}
  const tmp = join(cutRoot(), "sfx-build");
  await mkdir(tmp, { recursive: true });
  const ids = [];
  for (const [name, seconds, source, extra] of SFX_RECIPES) {
    const out = join(tmp, name.normalize("NFD").replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase() + ".wav");
    const filters = [extra, "aformat=sample_fmts=s16:channel_layouts=stereo", "alimiter=limit=0.95:level=disabled"].filter(Boolean).join(",");
    await runFfmpeg(["-y", "-v", "error", "-threads", "1", "-f", "lavfi", "-i", source, "-af", filters, "-t", String(seconds), "-ar", String(SR), out], { timeoutMs: 60_000 });
    const record = await importGeneratedMedia(out, "SFX · " + name + ".wav", { library: true, category: "sfx" });
    ids.push(record.id);
  }
  await writeFile(marker, JSON.stringify({ version: LIB_VERSION, ids, createdAt: new Date().toISOString() }) + "\n");
}
