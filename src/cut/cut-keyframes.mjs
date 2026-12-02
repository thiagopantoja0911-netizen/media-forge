// Keyframe helpers shared by the renderer (ASS events and ffmpeg expressions).
// A keyframe only sets the properties it lists; the rest carry over from the
// previous keyframe (or the layer's base values). Easing applies to the
// segment that ends at the keyframe.
export const FIELDS = ["x", "y", "scale", "rotation", "opacity"];
const fmt = n => (Math.round(n * 1e5) / 1e5).toString();

export function easeValue(ease, p) {
  p = Math.max(0, Math.min(1, p));
  if (ease === "in") return p * p;
  if (ease === "out") return 1 - (1 - p) * (1 - p);
  if (ease === "inout") return (1 - Math.cos(Math.PI * p)) / 2;
  return p;
}

// base: {x,y,scale,rotation,opacity}; kf: [{t,...}] relative times. Returns resolved states.
export function resolveStates(base, kf = []) {
  const states = [];
  let cur = { ...base };
  if (!kf.length || kf[0].t > 0) states.push({ t: 0, ease: "linear", ...cur });
  for (const k of kf) {
    cur = { ...cur };
    for (const f of FIELDS) if (k[f] !== undefined) cur[f] = k[f];
    states.push({ t: k.t, ease: k.ease || "inout", ...cur });
  }
  return states;
}

export function sampleStates(states, t) {
  if (t <= states[0].t) return { ...states[0] };
  for (let i = 1; i < states.length; i++) {
    const a = states[i - 1], b = states[i];
    if (t <= b.t) {
      const p = b.t > a.t ? easeValue(b.ease, (t - a.t) / (b.t - a.t)) : 1;
      const out = { t };
      for (const f of FIELDS) if (a[f] !== undefined) out[f] = a[f] + (b[f] - a[f]) * p;
      return out;
    }
  }
  return { ...states[states.length - 1] };
}

function easeExpr(ease, p) {
  if (ease === "in") return "pow(" + p + ",2)";
  if (ease === "out") return "(1-pow(1-" + p + ",2))";
  if (ease === "inout") return "((1-cos(PI*" + p + "))/2)";
  return p;
}

// ffmpeg expression for one field over absolute time tvar, states offset by t0.
export function piecewiseExpr(states, field, t0 = 0, tvar = "t") {
  const v = s => fmt(s[field]);
  if (states.length === 1) return v(states[0]);
  let expr = v(states[states.length - 1]);
  for (let i = states.length - 1; i >= 1; i--) {
    const a = states[i - 1], b = states[i];
    const ta = fmt(t0 + a.t), tb = fmt(t0 + b.t);
    const seg = a[field] === b[field] || b.t <= a.t ? v(a)
      : "(" + v(a) + "+(" + fmt(b[field] - a[field]) + ")*" + easeExpr(b.ease, "clip((" + tvar + "-" + ta + ")/" + fmt(b.t - a.t) + ",0,1)") + ")";
    expr = "if(lt(" + tvar + "," + tb + ")," + seg + "," + expr + ")";
  }
  return "if(lt(" + tvar + "," + fmt(t0 + states[0].t) + ")," + v(states[0]) + "," + expr + ")";
}
