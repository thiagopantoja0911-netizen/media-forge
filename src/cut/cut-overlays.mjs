// Text, caption and image layers for MediaForge Cortes.
// Text is rendered with libass (the bundled ffmpeg has no drawtext). A layer
// becomes several ASS events: enter animation, hold, exit animation, or one
// event per keyframe segment. Glow is a blurred copy on the layer below.
// Images are overlaid with alpha fades and slide/pop/keyframe motion.
import { fileURLToPath } from "node:url";
import { FONTS } from "./cut-store.mjs";
import { resolveStates, sampleStates, piecewiseExpr } from "./cut-keyframes.mjs";

export const FONTS_DIR = fileURLToPath(new URL("../../cut-studio/fonts/", import.meta.url));
const IN_DUR = 0.3, OUT_DUR = 0.25;
const fmt = n => (Math.round(n * 1e4) / 1e4).toString();
const r1 = n => Math.round(n * 10) / 10;

function assTime(t) {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60, c = cs % 100;
  return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + "." + String(c).padStart(2, "0");
}
// ASS colours are &HAABBGGRR (alpha 00 = opaque)
function assColor(hex) {
  return "&H00" + (hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3)).toUpperCase() + "&";
}
const alphaHex = opacity => "&H" + Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255).toString(16).padStart(2, "0").toUpperCase() + "&";

export function overlayAnimWindow(o) {
  const len = o.end - o.start;
  const kfMode = Array.isArray(o.kf) && o.kf.length > 0;
  const animIn = kfMode && o.animIn !== "none" ? "fade" : o.animIn;
  const animOut = kfMode && o.animOut !== "none" ? "fade" : o.animOut;
  const inD = animIn === "none" ? 0 : animIn === "typewriter" ? Math.min(len * 0.6, Math.max(0.5, (o.text || "").length * 0.045)) : Math.min(IN_DUR, len / 3);
  const outD = animOut === "none" ? 0 : Math.min(OUT_DUR, len / 3);
  return { inD, outD, animIn, animOut };
}

function slideOffset(anim, W, H) {
  const dx = W * 0.08, dy = H * 0.05;
  return { "slide-up": [0, dy], "slide-down": [0, -dy], "slide-left": [dx, 0], "slide-right": [-dx, 0] }[anim] || null;
}

function textStyle(o, W, H) {
  const font = FONTS[o.font] || FONTS.anton;
  const em = o.size * H;
  const fs = Math.max(8, Math.round(em * font.k));
  const bold = o.font === "poppins" ? "\\b1" : "\\b0";
  const face = "\\fn" + font.family + bold + "\\fs" + fs;
  const fill = face + "\\c" + assColor(o.color) +
    (o.box ? "\\3c" + assColor(o.boxColor) + "\\bord" + Math.round(em * 0.28) + "\\shad0"
      : "\\3c" + assColor(o.stroke) + "\\bord" + fmt(o.strokeWidth * em) + (o.shadow ? "\\shad" + Math.max(1, Math.round(em * 0.05)) + "\\4c&H99000000&" : "\\shad0"));
  const glow = o.glowSize > 0 && !o.box
    ? face + "\\c" + assColor(o.glowColor) + "\\3c" + assColor(o.glowColor) + "\\bord" + fmt(o.glowSize * em * 0.45 + o.strokeWidth * em) + "\\blur" + fmt(o.glowSize * em * 0.5) + "\\shad0"
    : null;
  return { em, fill, glow };
}

export function buildAss(project, overlays) {
  const W = project.width, H = project.height;
  const lines = [
    "[Script Info]", "ScriptType: v4.00+", "PlayResX: " + W, "PlayResY: " + H, "WrapStyle: 0", "ScaledBorderAndShadow: yes", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Txt,Anton,80,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,4,2,5,0,0,0,1",
    "Style: Box,Anton,80,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,3,12,0,5,0,0,0,1",
    "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  ];
  // 10% margins: text wraps inside 80% of the frame width (the editor preview does the same)
  const side = Math.round(W * 0.1);
  const push = (layer, a, b, style, tags, body) => {
    if (b - a >= 0.01) lines.push("Dialogue: " + layer + "," + assTime(a) + "," + assTime(b) + "," + style + ",," + side + "," + side + ",0,,{" + tags + "}" + body);
  };
  overlays.forEach((o, z) => {
    if (o.type === "text") textEvents(o, z, W, H, push);
    else if (o.type === "caption") captionEvents(o, z, W, H, push);
  });
  return lines.join("\n") + "\n";
}

function textEvents(o, z, W, H, push) {
  const { fill, glow } = textStyle(o, W, H);
  const an = o.align === "left" ? 4 : o.align === "right" ? 6 : 5;
  const text = (o.uppercase ? o.text.toLocaleUpperCase("pt-BR") : o.text).replace(/\r?\n/g, "\\N");
  const style = o.box ? "Box" : "Txt";
  const { inD, outD, animIn, animOut } = overlayAnimWindow(o);
  const both = (a, b, tags, body = text) => {
    if (glow) push(2 * z, a, b, style, "\\an" + an + glow + tags, body);
    push(2 * z + 1, a, b, style, "\\an" + an + fill + tags, body);
  };
  const t0 = o.start, t3 = o.end, len = o.end - o.start;
  if (Array.isArray(o.kf) && o.kf.length) {
    // keyframe mode: linear sub-segments (eased segments are subdivided)
    const states = resolveStates({ x: o.x, y: o.y, scale: 1, rotation: 0, opacity: o.opacity }, o.kf);
    const cuts = new Set([0, len]);
    for (let i = 1; i < states.length; i++) {
      const a = states[i - 1], b = states[i];
      const n = b.ease === "linear" ? 1 : 6;
      for (let k = 0; k <= n; k++) cuts.add(a.t + (b.t - a.t) * k / n);
    }
    if (inD > 0) cuts.add(inD);
    if (outD > 0) cuts.add(len - outD);
    const ts = [...cuts].filter(t => t >= 0 && t <= len).sort((a, b) => a - b);
    const fadeAt = t => (inD > 0 ? Math.min(1, t / inD) : 1) * (outD > 0 ? Math.min(1, (len - t) / outD) : 1);
    for (let i = 1; i < ts.length; i++) {
      const ta = ts[i - 1], tb = ts[i];
      if (tb - ta < 0.01) continue;
      const a = sampleStates(states, ta), b = sampleStates(states, tb);
      const dur = Math.round((tb - ta) * 1000);
      const tags = "\\move(" + r1(a.x * W) + "," + r1(a.y * H) + "," + r1(b.x * W) + "," + r1(b.y * H) + ",0," + dur + ")" +
        "\\fscx" + r1(a.scale * 100) + "\\fscy" + r1(a.scale * 100) + "\\frz" + r1(-a.rotation) + "\\alpha" + alphaHex(a.opacity * fadeAt(ta)) +
        "\\t(0," + dur + ",\\fscx" + r1(b.scale * 100) + "\\fscy" + r1(b.scale * 100) + "\\frz" + r1(-b.rotation) + "\\alpha" + alphaHex(b.opacity * fadeAt(tb)) + ")";
      both(t0 + ta, t0 + tb, tags);
    }
    return;
  }
  const x = Math.round(o.x * W), y = Math.round(o.y * H);
  const alpha = "\\alpha" + alphaHex(o.opacity);
  const pos = "\\pos(" + x + "," + y + ")" + alpha;
  const t1 = t0 + inD, t2 = t3 - outD;
  if (inD > 0) {
    const ms = Math.round(inD * 1000);
    const sl = slideOffset(animIn, W, H);
    if (animIn === "fade") both(t0, t1, pos + "\\fad(" + ms + ",0)");
    else if (sl) both(t0, t1, alpha + "\\move(" + (x + sl[0]) + "," + (y + sl[1]) + "," + x + "," + y + ",0," + ms + ")\\fad(" + Math.round(ms * 0.6) + ",0)");
    else if (animIn === "pop") both(t0, t1, pos + "\\fscx30\\fscy30\\t(0," + Math.round(ms * 0.65) + ",\\fscx112\\fscy112)\\t(" + Math.round(ms * 0.65) + "," + ms + ",\\fscx100\\fscy100)\\fad(" + Math.round(ms * 0.4) + ",0)");
    else if (animIn === "typewriter") {
      const chars = [...text.replace(/\\N/g, "\n")];
      const step = ms / Math.max(1, chars.length);
      const body = chars.map((c, i) => c === "\n" ? "\\N" : "{\\alpha&HFF&\\t(" + Math.round(i * step) + "," + Math.round(i * step + 1) + ",\\alpha" + alphaHex(o.opacity) + ")}" + c).join("");
      both(t0, t1, pos, body);
    }
  }
  both(t1, t2, pos);
  if (outD > 0) {
    const ms = Math.round(outD * 1000);
    const sl = slideOffset(animOut, W, H);
    if (animOut === "fade") both(t2, t3, pos + "\\fad(0," + ms + ")");
    else if (sl) both(t2, t3, alpha + "\\move(" + x + "," + y + "," + (x - sl[0]) + "," + (y - sl[1]) + ",0," + ms + ")\\fad(0," + Math.round(ms * 0.6) + ")");
    else if (animOut === "pop") both(t2, t3, pos + "\\t(0," + ms + ",\\fscx20\\fscy20)\\fad(0," + Math.round(ms * 0.5) + ")");
  }
}

// Groups caption words into on-screen chunks: at most `group` words, and a new
// chunk after a pause of 0.6 s or more.
export function captionChunks(o) {
  const chunks = [];
  let cur = [];
  for (const w of o.words) {
    const prev = cur[cur.length - 1];
    if (cur.length && (cur.length >= o.group || w.s - prev.e > 0.6)) { chunks.push(cur); cur = []; }
    cur.push(w);
  }
  if (cur.length) chunks.push(cur);
  return chunks.map((words, i, all) => {
    const next = all[i + 1];
    const last = words[words.length - 1];
    const end = next ? Math.min(next[0].s, last.e + 0.5) : last.e + 0.3;
    return { words, start: words[0].s, end: Math.max(end, last.e) };
  });
}

// Line text for a chunk: returns array of [word, isActive, isPast] with "\N" breaks.
export function captionLine(o, chunk, i) {
  let len = 0;
  return chunk.words.map((w, j) => {
    let sep = j === 0 ? "" : " ";
    if (j > 0 && len + w.w.length > 16) { sep = "\\N"; len = 0; }
    len += w.w.length + 1;
    return { sep, text: o.uppercase ? w.w.toLocaleUpperCase("pt-BR") : w.w, active: j === i, past: j < i };
  });
}

function captionEvents(o, z, W, H, push) {
  const { fill, glow } = textStyle({ ...o, box: false }, W, H);
  const pos = "\\an5\\pos(" + Math.round(o.x * W) + "," + Math.round(o.y * H) + ")\\alpha" + alphaHex(o.opacity);
  const base = "\\c" + assColor(o.color) + "\\fscx100\\fscy100";
  const hi = "\\c" + assColor(o.highlight);
  for (const chunk of captionChunks(o)) {
    chunk.words.forEach((w, i) => {
      const a = w.s, b = i + 1 < chunk.words.length ? chunk.words[i + 1].s : chunk.end;
      const parts = captionLine(o, chunk, i);
      let body, plain;
      if (o.mode === "word") {
        const t = parts[i].text;
        body = "{" + hi + "\\fscx70\\fscy70\\t(0,120,\\fscx100\\fscy100)}" + t; plain = t;
      } else {
        body = parts.map(p => {
          if (p.active && o.mode === "pop") return p.sep + "{" + hi + "\\fscx125\\fscy125\\t(0,110,\\fscx100\\fscy100)}" + p.text + "{" + base + "}";
          if (p.active || (o.mode === "karaoke" && p.past)) return p.sep + "{" + hi + "}" + p.text + "{" + base + "}";
          return p.sep + p.text;
        }).join("");
        plain = parts.map(p => p.sep + p.text).join("");
      }
      if (glow) push(2 * z, a, b, "Txt", pos + glow, plain);
      push(2 * z + 1, a, b, "Txt", pos + fill, body);
    });
  }
}

// Builds the image-overlay part of a filter graph. images: [{o, inputIndex}]
// Returns {chains, out} where out is the final video label.
export function imageOverlayGraph({ project, images, inLabel }) {
  const W = project.width, H = project.height;
  const chains = [];
  let cur = inLabel;
  images.forEach(({ o, inputIndex }, k) => {
    const { inD, outD, animIn, animOut } = overlayAnimWindow({ ...o, text: "" });
    const w = Math.max(2, Math.round(o.width * W / 2) * 2);
    const a = o.start, b = o.end;
    const kf = Array.isArray(o.kf) && o.kf.length ? resolveStates({ x: o.x, y: o.y, scale: 1, rotation: 0, opacity: o.opacity }, o.kf) : null;
    const f = ["[" + inputIndex + ":v]format=rgba"];
    const scaleKf = kf && kf.some(s => s.scale !== 1), rotKf = kf && kf.some(s => s.rotation !== 0);
    if (scaleKf || rotKf) {
      // rotate needs a fixed-size input: size once at the largest scale, rotate, then scale per frame.
      const maxS = Math.max(...kf.map(s => s.scale));
      f.push("scale=" + Math.max(2, Math.round(w * maxS / 2) * 2) + ":-2");
      if (rotKf) f.push("rotate=a='(" + piecewiseExpr(kf, "rotation", a) + ")*PI/180':ow='hypot(iw,ih)':oh='hypot(iw,ih)':c=none");
      if (scaleKf) f.push("scale=w='max(2,trunc(iw*(" + piecewiseExpr(kf, "scale", a) + ")/" + fmt(maxS) + "/2)*2)':h=-2:eval=frame");
    } else if (animIn === "pop" && inD > 0)
      f.push("scale=w='trunc(" + w + "*if(lt(t," + fmt(a) + "),0.3,min(1,0.3+0.7*(t-" + fmt(a) + ")/" + fmt(inD) + "))/2)*2':h=-2:eval=frame");
    else f.push("scale=" + w + ":-2");
    if (o.opacity < 1) f.push("colorchannelmixer=aa=" + fmt(o.opacity));
    if (inD > 0 && animIn !== "none") f.push("fade=t=in:st=" + fmt(a) + ":d=" + fmt(inD) + ":alpha=1");
    if (outD > 0 && animOut !== "none") f.push("fade=t=out:st=" + fmt(b - outD) + ":d=" + fmt(outD) + ":alpha=1");
    chains.push(f.join(",") + "[img" + k + "]");
    let xe, ye;
    if (kf) { xe = "(" + piecewiseExpr(kf, "x", a) + ")*" + W; ye = "(" + piecewiseExpr(kf, "y", a) + ")*" + H; }
    else {
      const sin = slideOffset(animIn, W, H), sout = slideOffset(animOut, W, H);
      const motion = (axis, base) => {
        let e = base;
        if (sin && inD > 0) e += "+" + fmt(sin[axis]) + "*max(0,1-(t-" + fmt(a) + ")/" + fmt(inD) + ")";
        if (sout && outD > 0) e += "-" + fmt(sout[axis]) + "*max(0,(t-" + fmt(b - outD) + ")/" + fmt(outD) + ")";
        return e;
      };
      xe = motion(0, fmt(o.x * W)); ye = motion(1, fmt(o.y * H));
    }
    const next = "[ov" + k + "]";
    chains.push(cur + "[img" + k + "]overlay=x='" + xe + "-overlay_w/2':y='" + ye + "-overlay_h/2':enable='between(t," + fmt(a) + "," + fmt(b) + ")':eval=frame:format=auto" + next);
    cur = next;
  });
  return { chains, out: cur };
}
