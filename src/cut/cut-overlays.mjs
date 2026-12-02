// Text and image layers for MediaForge Cortes.
// Text is rendered with libass (the bundled ffmpeg has no drawtext): each
// layer becomes up to three ASS events (enter animation, hold, exit animation).
// Images are overlaid with alpha fades and optional slide/pop motion.
import { fileURLToPath } from "node:url";
import { FONTS } from "./cut-store.mjs";

export const FONTS_DIR = fileURLToPath(new URL("../../cut-studio/fonts/", import.meta.url));
const IN_DUR = 0.3, OUT_DUR = 0.25;
const fmt = n => (Math.round(n * 1e4) / 1e4).toString();

function assTime(t) {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60, c = cs % 100;
  return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + "." + String(c).padStart(2, "0");
}
// ASS colours are &HAABBGGRR (alpha 00 = opaque)
function assColor(hex, alpha = 0) {
  const r = hex.slice(1, 3), g = hex.slice(3, 5), b = hex.slice(5, 7);
  return "&H" + alpha.toString(16).padStart(2, "0").toUpperCase() + (b + g + r).toUpperCase() + "&";
}
const alphaHex = opacity => "&H" + Math.round((1 - opacity) * 255).toString(16).padStart(2, "0").toUpperCase() + "&";

export function overlayAnimWindow(o) {
  const len = o.end - o.start;
  const inD = o.animIn === "none" ? 0 : o.animIn === "typewriter" ? Math.min(len * 0.6, Math.max(0.5, o.text.length * 0.045)) : Math.min(IN_DUR, len / 3);
  const outD = o.animOut === "none" ? 0 : Math.min(OUT_DUR, len / 3);
  return { inD, outD };
}

function slideOffset(anim, W, H) {
  const dx = W * 0.08, dy = H * 0.05;
  return { "slide-up": [0, dy], "slide-down": [0, -dy], "slide-left": [dx, 0], "slide-right": [-dx, 0] }[anim] || null;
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
  overlays.forEach((o, layer) => {
    if (o.type !== "text") return;
    const font = FONTS[o.font] || FONTS.anton;
    const em = o.size * H; // CSS font-size in output pixels
    const fs = Math.max(8, Math.round(em * font.k));
    const x = Math.round(o.x * W), y = Math.round(o.y * H);
    const an = o.align === "left" ? 4 : o.align === "right" ? 6 : 5;
    const bold = o.font === "poppins" ? "\\b1" : "\\b0";
    const base = "\\an" + an + "\\fn" + font.family + bold + "\\fs" + fs + "\\c" + assColor(o.color) +
      (o.box ? "\\3c" + assColor(o.boxColor) + "\\bord" + Math.round(em * 0.28) + "\\shad0"
        : "\\3c" + assColor(o.stroke) + "\\bord" + fmt(o.strokeWidth * em) + (o.shadow ? "\\shad" + Math.max(1, Math.round(em * 0.05)) + "\\4c&H99000000&" : "\\shad0")) +
      "\\alpha" + alphaHex(o.opacity);
    let text = (o.uppercase ? o.text.toLocaleUpperCase("pt-BR") : o.text).replace(/\r?\n/g, "\\N");
    const style = o.box ? "Box" : "Txt";
    const { inD, outD } = overlayAnimWindow(o);
    const t0 = o.start, t3 = o.end, t1 = t0 + inD, t2 = t3 - outD;
    const ev = (a, b, tags, body = text) => { if (b - a >= 0.01) lines.push("Dialogue: " + layer + "," + assTime(a) + "," + assTime(b) + "," + style + ",,0,0,0,,{" + tags + "}" + body); };
    const pos = "\\pos(" + x + "," + y + ")";
    // enter
    if (inD > 0) {
      const ms = Math.round(inD * 1000);
      const sl = slideOffset(o.animIn, W, H);
      if (o.animIn === "fade") ev(t0, t1, base + pos + "\\fad(" + ms + ",0)");
      else if (sl) ev(t0, t1, base + "\\move(" + (x + sl[0]) + "," + (y + sl[1]) + "," + x + "," + y + ",0," + ms + ")\\fad(" + Math.round(ms * 0.6) + ",0)");
      else if (o.animIn === "pop") ev(t0, t1, base + pos + "\\fscx30\\fscy30\\t(0," + Math.round(ms * 0.65) + ",\\fscx112\\fscy112)\\t(" + Math.round(ms * 0.65) + "," + ms + ",\\fscx100\\fscy100)\\fad(" + Math.round(ms * 0.4) + ",0)");
      else if (o.animIn === "typewriter") {
        const chars = [...text.replace(/\\N/g, "\n")];
        const step = ms / Math.max(1, chars.length);
        const body = chars.map((c, i) => c === "\n" ? "\\N" : "{\\alpha&HFF&\\t(" + Math.round(i * step) + "," + Math.round(i * step + 1) + ",\\alpha" + alphaHex(o.opacity) + ")}" + c).join("");
        ev(t0, t1, base + pos, body);
      }
    }
    // hold
    ev(t1, t2, base + pos);
    // exit
    if (outD > 0) {
      const ms = Math.round(outD * 1000);
      const sl = slideOffset(o.animOut, W, H);
      if (o.animOut === "fade") ev(t2, t3, base + pos + "\\fad(0," + ms + ")");
      else if (sl) ev(t2, t3, base + "\\move(" + x + "," + y + "," + (x - sl[0]) + "," + (y - sl[1]) + ",0," + ms + ")\\fad(0," + Math.round(ms * 0.6) + ")");
      else if (o.animOut === "pop") ev(t2, t3, base + pos + "\\t(0," + ms + ",\\fscx20\\fscy20)\\fad(0," + Math.round(ms * 0.5) + ")");
    }
  });
  return lines.join("\n") + "\n";
}

// Builds the image-overlay part of a filter graph. images: [{o, inputIndex}]
// Returns {chains, out} where out is the final video label.
export function imageOverlayGraph({ project, images, inLabel }) {
  const W = project.width, H = project.height;
  const chains = [];
  let cur = inLabel;
  images.forEach(({ o, inputIndex }, k) => {
    const { inD, outD } = overlayAnimWindow({ ...o, text: "" });
    const w = Math.max(2, Math.round(o.width * W / 2) * 2);
    const a = o.start, b = o.end;
    const f = ["[" + inputIndex + ":v]format=rgba"];
    if (o.animIn === "pop" && inD > 0)
      f.push("scale=w='trunc(" + w + "*if(lt(t," + fmt(a) + "),0.3,min(1,0.3+0.7*(t-" + fmt(a) + ")/" + fmt(inD) + "))/2)*2':h=-2:eval=frame");
    else f.push("scale=" + w + ":-2");
    if (o.opacity < 1) f.push("colorchannelmixer=aa=" + fmt(o.opacity));
    if (inD > 0 && o.animIn !== "none") f.push("fade=t=in:st=" + fmt(a) + ":d=" + fmt(inD) + ":alpha=1");
    if (outD > 0 && o.animOut !== "none") f.push("fade=t=out:st=" + fmt(b - outD) + ":d=" + fmt(outD) + ":alpha=1");
    chains.push(f.join(",") + "[img" + k + "]");
    const cx = fmt(o.x * W), cy = fmt(o.y * H);
    const sin = slideOffset(o.animIn, W, H), sout = slideOffset(o.animOut, W, H);
    const motion = (axis, base) => {
      let e = base;
      if (sin && inD > 0) e += "+" + fmt(sin[axis]) + "*max(0,1-(t-" + fmt(a) + ")/" + fmt(inD) + ")";
      if (sout && outD > 0) e += "-" + fmt(sout[axis]) + "*max(0,(t-" + fmt(b - outD) + ")/" + fmt(outD) + ")";
      return e;
    };
    const next = "[ov" + k + "]";
    chains.push(cur + "[img" + k + "]overlay=x='" + motion(0, cx) + "-overlay_w/2':y='" + motion(1, cy) + "-overlay_h/2':enable='between(t," + fmt(a) + "," + fmt(b) + ")':eval=frame:format=auto" + next);
    cur = next;
  });
  return { chains, out: cur };
}
