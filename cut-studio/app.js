// MediaForge Cortes — editor de cortes online. Vanilla JS, no build step.
const $ = s => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k === "style") n.style.cssText = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) n.append(kid.nodeType ? kid : String(kid));
  return n;
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = n => Math.round(n * 1000) / 1000;
const uid = () => Math.random().toString(36).slice(2, 12);
const tc = s => { s = Math.max(0, s || 0); const m = Math.floor(s / 60); return String(m).padStart(2, "0") + ":" + (s - m * 60).toFixed(2).padStart(5, "0"); };
const ROLE_LANE = { music: "#laneMusic", sfx: "#laneSfx", voice: "#laneVoice" };
const ROLE_NAME = { music: "Música", sfx: "SFX", voice: "Voz" };

const state = {
  project: null, media: new Map(), filter: "", selected: null, t: 0, playing: false,
  zoom: 90, undo: [], redo: [], dirty: 0, saving: false, savedDirty: 0, fonts: []
};
const FILTER_NAMES = { none: "Nenhum", vivid: "Vivo", warm: "Quente", cool: "Frio", bw: "Preto e branco", vintage: "Vintage", cinema: "Cinema", fade: "Desbotado" };
const FILTER_CSS = { vivid: "saturate(1.35) contrast(1.06)", warm: "sepia(.18) saturate(1.12)", cool: "saturate(.95) hue-rotate(-12deg) brightness(1.02)",
  bw: "grayscale(1) contrast(1.12)", vintage: "sepia(.35) contrast(.95) saturate(.85)", cinema: "contrast(1.12) saturate(.9)", fade: "contrast(.85) brightness(1.04) saturate(.8)" };
const TRANS_NAMES = { cut: "Corte seco", "dip-black": "Passagem pelo preto", "dip-white": "Passagem pelo branco", flash: "Flash branco" };
const ANIM_NAMES = { none: "Nenhuma", fade: "Aparecer (fade)", "slide-up": "Subir", "slide-down": "Descer", "slide-left": "Da direita", "slide-right": "Da esquerda", pop: "Pop", typewriter: "Máquina de escrever" };

/* ---------------- API ---------------- */
async function api(path, { method = "GET", body, raw } = {}) {
  const res = await fetch("/api/cut" + path, {
    method, credentials: "same-origin",
    headers: raw ? { "content-type": "application/octet-stream" } : body ? { "content-type": "application/json" } : {},
    body: raw ?? (body ? JSON.stringify(body) : undefined)
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { location.href = "/dashboard"; throw new Error("Sessão expirada"); }
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || "Erro " + res.status), { status: res.status, data });
  return data;
}
let toastTimer;
function toast(msg, err) {
  const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), err ? 6000 : 2600);
}

/* ---------------- model helpers ---------------- */
const P = () => state.project;
const frameDur = () => 1 / (P()?.fps || 30);
const clipLen = c => (c.out - c.in) / (c.speed || 1);
function clipStarts() { let s = 0; return P().clips.map(c => { const a = s; s += clipLen(c); return a; }); }
const total = () => P() ? P().clips.reduce((s, c) => s + clipLen(c), 0) : 0;
function clipAt(t) {
  const starts = clipStarts();
  for (let i = 0; i < P().clips.length; i++) if (t < starts[i] + clipLen(P().clips[i]) - 1e-6) return { i, start: starts[i], clip: P().clips[i] };
  return null;
}
const media = id => state.media.get(id);

function snapshot() { return JSON.stringify({ clips: P().clips, tracks: P().tracks, overlays: P().overlays, clipAudio: P().clipAudio, fit: P().fit, aspectRatio: P().aspectRatio, fps: P().fps, title: P().title }); }
function commit(mutator) {
  state.undo.push(snapshot()); if (state.undo.length > 120) state.undo.shift(); state.redo = [];
  mutator();
  changed();
}
function restore(json) { Object.assign(P(), JSON.parse(json)); changed(); }
function changed() { state.dirty++; renderAll(); scheduleSave(); }

/* ---------------- saving ---------------- */
let saveTimer;
function scheduleSave() { setSaveState("dirty"); clearTimeout(saveTimer); saveTimer = setTimeout(save, 700); }
function setSaveState(s, msg) {
  const n = $("#saveState");
  n.className = "save" + (s === "dirty" ? " dirty" : s === "err" ? " err" : "");
  n.textContent = msg || (s === "dirty" ? "● alterações" : s === "saving" ? "salvando…" : s === "err" ? "erro ao salvar" : "✓ salvo");
}
async function save() {
  if (!P() || state.saving) { if (state.saving) scheduleSave(); return; }
  if (state.savedDirty === state.dirty) return setSaveState("ok");
  state.saving = true; const sent = state.dirty; setSaveState("saving");
  const p = P();
  try {
    const out = await api("/projects/" + p.id, { method: "PUT", body: { expectedRevision: p.revision,
      project: { title: p.title, aspectRatio: p.aspectRatio, fps: p.fps, fit: p.fit, clipAudio: p.clipAudio, clips: p.clips, tracks: p.tracks, overlays: p.overlays } } });
    p.revision = out.project.revision; p.duration = out.project.duration;
    if (state.dirty === sent) { // nothing changed meanwhile: adopt normalized server values
      p.clips = out.project.clips; p.tracks = out.project.tracks; p.overlays = out.project.overlays || []; p.clipAudio = out.project.clipAudio; renderAll();
    }
    state.savedDirty = sent;
    setSaveState(state.dirty === sent ? "ok" : "dirty");
    if (state.dirty !== sent) scheduleSave();
    refreshProjectList(false);
  } catch (e) {
    setSaveState("err", e.status === 409 ? "conflito — recarregue" : "erro: " + e.message);
    toast(e.message, true);
  } finally { state.saving = false; }
}
async function flushSave() { clearTimeout(saveTimer); for (let i = 0; i < 20 && (state.saving || state.savedDirty !== state.dirty); i++) { if (!state.saving) await save(); else await new Promise(r => setTimeout(r, 150)); } }

/* ---------------- projects & media ---------------- */
async function refreshProjectList(select = true) {
  const { projects } = await api("/projects");
  const s = $("#projectSelect"); s.textContent = "";
  for (const p of projects) s.append(el("option", { value: p.id }, p.title + " · " + tc(p.duration || 0)));
  if (P()) s.value = P().id;
  if (select && !P()) {
    const want = new URLSearchParams(location.search).get("project");
    const id = projects.find(p => p.id === want)?.id || projects[0]?.id;
    if (id) await openProject(id); else await newProject();
  }
}
async function openProject(id) {
  await flushSave();
  const { project } = await api("/projects/" + id);
  project.overlays = project.overlays || [];
  for (const n of layerEls.values()) n.remove(); layerEls.clear();
  state.project = project; state.undo = []; state.redo = []; state.selected = null; state.dirty = state.savedDirty = 0;
  await refreshMedia();
  history.replaceState(null, "", "/cortes?project=" + id);
  $("#titleInput").value = project.title; $("#projectSelect").value = id;
  pause(); state.t = 0; fitZoom(); renderAll(); seek(0); setSaveState("ok");
}
async function newProject() {
  const title = "Corte " + new Date().toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const { project } = await api("/projects", { method: "POST", body: { title, aspectRatio: "9:16", fps: 30 } });
  state.project = null; await refreshProjectList(false); await openProject(project.id);
}
async function refreshMedia() {
  const { media: list } = await api("/media" + (P() ? "?projectId=" + P().id : ""));
  state.media = new Map(list.map(m => [m.id, m]));
  renderMedia(); renderAll();
}

/* ---------------- uploads ---------------- */
async function uploadFile(file) {
  const row = el("div", { class: "up" }, el("div", {}, file.name), el("div", { class: "bar" }, el("i")));
  $("#uploads").append(row);
  const bar = row.querySelector("i");
  try {
    const start = await api("/uploads", { method: "POST", body: { filename: file.name, size: file.size, projectId: P()?.id } });
    let chunk = start.chunkBytes || 4 * 1024 * 1024, offset = 0;
    while (offset < file.size) {
      const part = file.slice(offset, offset + chunk);
      try {
        const r = await api("/uploads/" + start.uploadId + "?offset=" + offset, { method: "PUT", raw: part });
        offset = r.received;
      } catch (e) {
        if (e.status === 413 && chunk > 256 * 1024) { chunk = Math.floor(chunk / 2); continue; }
        if (e.status === 409 && Number.isFinite(e.data?.expectedOffset)) { offset = e.data.expectedOffset; continue; }
        throw e;
      }
      bar.style.width = (offset / file.size * 100).toFixed(1) + "%";
    }
    row.firstChild.textContent = file.name + " · processando…";
    const { media: m } = await api("/uploads/" + start.uploadId + "/finish", { method: "POST" });
    state.media.set(m.id, m); renderMedia();
    row.remove();
    toast("Enviado: " + m.name);
  } catch (e) {
    row.classList.add("err"); row.firstChild.textContent = file.name + " — " + e.message;
    setTimeout(() => row.remove(), 9000);
  }
}
async function uploadMany(files) { for (const f of files) await uploadFile(f); }

/* ---------------- media bin ---------------- */
function renderMedia() {
  const list = $("#mediaList"); list.textContent = "";
  const items = [...state.media.values()].filter(m => state.filter === "sfx" ? m.library : !m.library && (!state.filter || m.kind === state.filter));
  $("#mediaCount").textContent = state.media.size;
  if (!items.length) { list.append(el("p", { class: "muted" }, "Nenhuma mídia ainda.")); return; }
  for (const m of items) {
    const thumb = el("div", { class: "thumb" + (m.kind === "audio" ? " audio" : ""), style: m.thumbUrl ? "background-image:url('" + m.thumbUrl + "')" : "" },
      m.duration ? el("span", { class: "dur" }, tc(m.duration)) : null);
    const btns = el("div", { class: "btns" });
    if (m.library) {
      btns.append(el("button", { title: "Ouvir", onclick: () => previewSound(m) }, "▶"));
      btns.append(el("button", { onclick: () => addTrack(m, "sfx") }, "+ SFX"));
    } else if (m.kind !== "audio") {
      btns.append(el("button", { onclick: () => addClip(m) }, "+ Timeline"));
      if (m.kind === "image") btns.append(el("button", { title: "Colocar por cima do vídeo", onclick: () => addImageOverlay(m) }, "+ Sobrepor"));
    } else {
      btns.append(el("button", { onclick: () => addTrack(m, "music") }, "+ Música"));
      btns.append(el("button", { onclick: () => addTrack(m, "sfx") }, "+ SFX"));
      btns.append(el("button", { onclick: () => addTrack(m, "voice") }, "+ Voz"));
    }
    if (m.kind === "video" && m.hasAudio) btns.append(el("button", { title: "Usar só o som deste vídeo", onclick: () => addTrack(m, "sfx") }, "+ Som"));
    if (!m.library) btns.append(el("button", { class: "del", title: "Apagar mídia", onclick: () => removeMedia(m) }, "✕"));
    const item = el("div", { class: "item", draggable: "true" }, thumb,
      el("div", { class: "meta" }, el("span", { class: "name", title: m.name }, m.name),
        m.library ? el("span", { class: "lib" }, "BIBLIOTECA") : null,
        el("span", { class: "kind" }, m.kind + (m.width ? " · " + m.width + "×" + m.height : "") + (m.kind === "video" && !m.hasAudio ? " · mudo" : "")), btns));
    item.addEventListener("dragstart", e => { e.dataTransfer.setData("text/mediaforge-media", m.id); e.dataTransfer.effectAllowed = "copy"; });
    list.append(item);
  }
}
async function removeMedia(m) {
  if (!confirm("Apagar \"" + m.name + "\" do servidor?")) return;
  try { await api("/media/" + m.id, { method: "DELETE" }); state.media.delete(m.id); renderMedia(); }
  catch (e) { toast(e.message, true); }
}

/* ---------------- edits ---------------- */
function addClip(m, index) {
  if (!P()) return;
  const dur = m.kind === "image" ? 2 : m.duration;
  const clip = { id: uid(), mediaId: m.id, in: 0, out: r3(dur) };
  commit(() => {
    const sel = state.selected?.type === "clip" ? P().clips.findIndex(c => c.id === state.selected.id) : -1;
    const at = Number.isInteger(index) ? index : sel >= 0 ? sel + 1 : P().clips.length;
    P().clips.splice(at, 0, clip);
    state.selected = { type: "clip", id: clip.id };
  });
}
function addTrack(m, role, start) {
  if (!P()) return;
  const t = { id: uid(), mediaId: m.id, role, start: r3(start ?? (role === "music" ? 0 : state.t)), in: 0, out: r3(m.duration),
    volume: role === "music" ? 0.5 : 1, fadeIn: 0, fadeOut: role === "music" ? 1 : 0 };
  commit(() => { P().tracks.push(t); state.selected = { type: "track", id: t.id }; });
}
function selectedItem() {
  const s = state.selected; if (!s || !P()) return null;
  return s.type === "clip" ? P().clips.find(c => c.id === s.id) : s.type === "overlay" ? P().overlays.find(o => o.id === s.id) : P().tracks.find(t => t.id === s.id);
}
let soundPreview;
function previewSound(m) { soundPreview?.pause(); soundPreview = new Audio(m.fileUrl); soundPreview.play().catch(() => {}); }
function addTextOverlay() {
  if (!P()) return;
  const start = r3(state.t), end = r3(Math.max(start + 0.5, Math.min(start + 2, total() || start + 2)));
  const o = { id: uid(), type: "text", text: "SEU TEXTO", start, end, x: 0.5, y: 0.2, opacity: 1, animIn: "pop", animOut: "fade",
    font: "anton", size: 0.06, color: "#ffffff", stroke: "#000000", strokeWidth: 0.06, shadow: true, box: false, boxColor: "#000000", uppercase: false, align: "center" };
  commit(() => { P().overlays.push(o); state.selected = { type: "overlay", id: o.id }; });
  setTimeout(() => document.querySelector("#inspector textarea")?.select(), 30);
}
function addImageOverlay(m) {
  if (!P()) return;
  const start = r3(state.t);
  const o = { id: uid(), type: "image", mediaId: m.id, start, end: r3(start + 2), x: 0.5, y: 0.5, width: 0.4, opacity: 1, animIn: "pop", animOut: "fade" };
  commit(() => { P().overlays.push(o); state.selected = { type: "overlay", id: o.id }; });
}
function deleteSelected() {
  const s = state.selected; if (!s) return;
  commit(() => {
    if (s.type === "clip") P().clips = P().clips.filter(c => c.id !== s.id);
    else if (s.type === "overlay") P().overlays = P().overlays.filter(o => o.id !== s.id);
    else P().tracks = P().tracks.filter(t => t.id !== s.id);
    state.selected = null;
  });
}
function duplicateSelected() {
  const it = selectedItem(); if (!it) return;
  commit(() => {
    const copy = { ...it, id: uid() };
    if (state.selected.type === "clip") { const i = P().clips.indexOf(it); P().clips.splice(i + 1, 0, copy); }
    else if (state.selected.type === "overlay") { const d = it.end - it.start; copy.start = r3(it.end); copy.end = r3(it.end + d); P().overlays.push(copy); }
    else { copy.start = r3(it.start + (it.out - it.in)); P().tracks.push(copy); }
    state.selected = { type: state.selected.type, id: copy.id };
  });
}
function split() {
  if (!P()) return;
  const f = frameDur();
  if (state.selected?.type === "overlay") {
    const o = selectedItem();
    if (state.t <= o.start + 0.05 || state.t >= o.end - 0.05) return toast("Coloque o playhead dentro da camada selecionada.");
    return commit(() => { const b = { ...o, id: uid(), start: r3(state.t) }; o.end = r3(state.t); o.animOut = "none"; b.animIn = "none"; P().overlays.push(b); state.selected = { type: "overlay", id: b.id }; });
  }
  if (state.selected?.type === "track") {
    const t = selectedItem(); const local = t.in + (state.t - t.start);
    if (local <= t.in + 0.05 || local >= t.out - 0.05) return toast("Coloque o playhead dentro da faixa selecionada.");
    return commit(() => { const b = { ...t, id: uid(), start: r3(state.t), in: r3(local) }; t.out = r3(local); t.fadeOut = 0; b.fadeIn = 0; P().tracks.push(b); state.selected = { type: "track", id: b.id }; });
  }
  const hit = clipAt(state.t); if (!hit) return toast("Playhead fora dos clipes.");
  const c = hit.clip; const local = c.in + (state.t - hit.start) * (c.speed || 1);
  if (local - c.in < f || c.out - local < f) return toast("Muito perto do corte; mova o playhead.");
  commit(() => {
    const b = { ...c, id: uid(), in: r3(local) }; c.out = r3(local);
    P().clips.splice(hit.i + 1, 0, b); state.selected = { type: "clip", id: b.id };
  });
}
function moveClip(from, to) {
  if (from === to || from + 1 === to) return;
  commit(() => { const [c] = P().clips.splice(from, 1); P().clips.splice(to > from ? to - 1 : to, 0, c); });
}

/* ---------------- playback engine ---------------- */
const vids = [$("#vidA"), $("#vidB")];
let activeVid = 0, shownClip = -1, raf = 0, clockBase = 0, clockT0 = 0;
const audios = new Map(); // trackId -> HTMLAudioElement

function showLayer(kind) {
  vids.forEach((v, i) => v.classList.toggle("show", kind === "video" && i === activeVid));
  $("#still").classList.toggle("show", kind === "image");
}
function prepareVideo(v, m, local, rate) {
  if (v.dataset.src !== m.fileUrl) { v.dataset.src = m.fileUrl; v.src = m.fileUrl; }
  if (Math.abs(v.currentTime - local) > 0.04) { try { v.currentTime = local; } catch {} }
  v.playbackRate = rate;
}
function applyFrame(t, playing) {
  const p = P(); if (!p) return;
  $("#empty").style.display = p.clips.length ? "none" : "grid";
  const hit = clipAt(Math.min(t, Math.max(0, total() - 1e-4)));
  renderLayers(t); renderDip(t, hit);
  if (!hit) { showLayer(null); vids.forEach(v => v.pause()); return; }
  const m = media(hit.clip.mediaId); if (!m) return;
  const look = clipCss(hit.clip);
  vids.forEach(v => { if (v.style.filter !== look) v.style.filter = look; }); $("#still").style.filter = look;
  const cs = camStateAt(hit.clip, t - hit.start), sh = hit.clip.shake || 0;
  const zz = cs.scale + sh * 0.06;
  const sx = sh ? sh * 0.022 * (Math.sin(t * 21) + 0.6 * Math.sin(t * 37 + 1.3)) : 0, sy = sh ? sh * 0.022 * 0.56 * (Math.sin(t * 19 + 0.7) + 0.6 * Math.sin(t * 33)) : 0;
  const camT = (cs.scale !== 1 || cs.x || cs.y || cs.rotation || sh) ? "rotate(" + cs.rotation + "deg) translate(" + (-(cs.x + sx) * 100) + "%," + (-(cs.y + sy) * 100) + "%) scale(" + zz + ")" : "";
  vids.forEach(v => { if (v.style.transform !== camT) v.style.transform = camT; }); $("#still").style.transform = camT;
  const speed = hit.clip.speed || 1;
  const local = hit.clip.in + (t - hit.start) * speed;
  if (m.kind === "image") {
    if ($("#still").dataset.src !== m.fileUrl) { $("#still").src = m.fileUrl; $("#still").dataset.src = m.fileUrl; }
    vids.forEach(v => v.pause()); showLayer("image"); shownClip = hit.i;
  } else {
    if (shownClip !== hit.i) {
      const standby = vids[1 - activeVid];
      if (standby.dataset.src === m.fileUrl && Math.abs(standby.currentTime - local) < 0.25) activeVid = 1 - activeVid; // preloaded
      shownClip = hit.i;
    }
    const v = vids[activeVid];
    v.muted = p.clipAudio.muted; v.volume = clamp((hit.clip.volume ?? 1) * p.clipAudio.volume, 0, 1);
    if (!playing || v.paused || Math.abs(v.currentTime - local) > 0.18) prepareVideo(v, m, local, speed);
    if (playing && v.paused) v.play().catch(() => {});
    if (!playing && !v.paused) v.pause();
    vids[1 - activeVid].pause();
    showLayer("video");
    // preload the next clip on the standby element
    const next = p.clips[hit.i + 1]; const nm = next && media(next.mediaId);
    if (nm && nm.kind === "video") { const sb = vids[1 - activeVid]; if (sb.dataset.src !== nm.fileUrl || Math.abs(sb.currentTime - next.in) > 0.05) prepareVideo(sb, nm, next.in, next.speed || 1); }
  }
  syncAudio(t, playing);
}
function clipCss(c) {
  let f = FILTER_CSS[c.filter] || "";
  if (c.adjust) f += " brightness(" + (1 + c.adjust.brightness) + ") contrast(" + c.adjust.contrast + ") saturate(" + c.adjust.saturation + ")";
  return f.trim() || "none";
}
function renderDip(t, hit) {
  const d = $("#dip"); let op = 0, color = "#000";
  if (hit) {
    const len = clipLen(hit.clip), lt = t - hit.start, c = hit.clip, next = P().clips[hit.i + 1];
    const din = Math.min(c.transitionDuration || 0.2, len / 2), dout = Math.min(next?.transitionDuration || 0.2, len / 2);
    if (c.transition && c.transition !== "cut" && lt < din) { op = 1 - lt / din; color = c.transition === "dip-black" ? "#000" : "#fff"; }
    else if (next && /^dip-/.test(next.transition || "") && len - lt < dout) { op = 1 - (len - lt) / dout; color = next.transition === "dip-black" ? "#000" : "#fff"; }
  }
  d.style.opacity = op; d.style.background = color;
}
const fontById = id => state.fonts.find(f => f.id === id) || state.fonts[0] || { family: "Anton", k: 1.73, weight: 400 };
function animWindow(o) {
  const len = o.end - o.start, kfMode = o.kf?.length > 0;
  const animIn = kfMode && o.animIn !== "none" ? "fade" : o.animIn, animOut = kfMode && o.animOut !== "none" ? "fade" : o.animOut;
  const inD = animIn === "none" ? 0 : animIn === "typewriter" ? Math.min(len * 0.6, Math.max(0.5, (o.text || "").length * 0.045)) : Math.min(0.3, len / 3);
  const outD = animOut === "none" ? 0 : Math.min(0.25, len / 3);
  return { inD, outD, animIn, animOut };
}
/* keyframes (mirror of src/cut/cut-keyframes.mjs) */
const KF_FIELDS = ["x", "y", "scale", "rotation", "opacity"];
function easeV(e, p) { p = clamp(p, 0, 1); return e === "in" ? p * p : e === "out" ? 1 - (1 - p) * (1 - p) : e === "inout" ? (1 - Math.cos(Math.PI * p)) / 2 : p; }
function kfStates(base, kf) {
  const st = []; let cur = { ...base };
  if (!kf.length || kf[0].t > 0) st.push({ t: 0, ease: "linear", ...cur });
  for (const k of kf) { cur = { ...cur }; for (const f of KF_FIELDS) if (k[f] !== undefined) cur[f] = k[f]; st.push({ ...cur, t: k.t, ease: k.ease || "inout" }); }
  return st;
}
function kfSample(st, t) {
  if (t <= st[0].t) return { ...st[0] };
  for (let i = 1; i < st.length; i++) { const a = st[i - 1], b = st[i]; if (t <= b.t) { const p = b.t > a.t ? easeV(b.ease, (t - a.t) / (b.t - a.t)) : 1; const o = {}; for (const f of KF_FIELDS) o[f] = a[f] + (b[f] - a[f]) * p; return o; } }
  return { ...st[st.length - 1] };
}
const overlayBase = o => ({ x: o.x, y: o.y, scale: 1, rotation: 0, opacity: o.opacity });
function overlayStateAt(o, t) { return o.kf?.length ? kfSample(kfStates(overlayBase(o), o.kf), t - o.start) : overlayBase(o); }
function camStateAt(c, lt) {
  if (!c.cam?.length) return { scale: 1, x: 0, y: 0, rotation: 0 };
  return kfSample(kfStates({ x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, c.cam.map(k => ({ t: k.t, ease: k.ease, x: k.x, y: k.y, scale: k.zoom, rotation: k.rotation }))), lt);
}
/* captions (mirror of captionChunks/captionLine) */
function captionChunks(o) {
  const chunks = []; let cur = [];
  for (const w of o.words) { const prev = cur[cur.length - 1]; if (cur.length && (cur.length >= o.group || w.s - prev.e > 0.6)) { chunks.push(cur); cur = []; } cur.push(w); }
  if (cur.length) chunks.push(cur);
  return chunks.map((words, i, all) => { const next = all[i + 1], last = words[words.length - 1]; const end = next ? Math.min(next[0].s, last.e + 0.5) : last.e + 0.3; return { words, start: words[0].s, end: Math.max(end, last.e) }; });
}
const layerEls = new Map();
function styleText(n, span, o, em, f) {
  n.style.fontFamily = "'" + f.family + "'"; n.style.fontWeight = f.weight; n.style.fontSize = em + "px"; n.style.lineHeight = f.k;
  n.style.textAlign = o.align || "center"; n.style.color = o.color;
  const glow = o.glowSize > 0 && !o.box ? ", 0 0 " + (o.glowSize * em * 0.5) + "px " + o.glowColor + ", 0 0 " + (o.glowSize * em) + "px " + o.glowColor : "";
  if (o.box) { span.style.background = o.boxColor; span.style.padding = "0 .28em"; n.style.webkitTextStroke = "0"; n.style.textShadow = "none"; }
  else {
    span.style.background = "none"; span.style.padding = "0";
    n.style.webkitTextStroke = (2 * o.strokeWidth * em) + "px " + o.stroke;
    n.style.textShadow = (o.shadow ? (em * 0.05) + "px " + (em * 0.05) + "px 0 rgba(0,0,0,.6)" : "0 0 0 transparent") + glow;
  }
}
function renderLayers(t) {
  const box = $("#layers"), p = P(); if (!p) return;
  const W = box.clientWidth, H = box.clientHeight; if (!W || !H) return;
  const live = new Set();
  p.overlays.forEach((o, z) => {
    if (t < o.start || t >= o.end) return;
    let chunk = null, wi = -1;
    if (o.type === "caption") {
      chunk = captionChunks(o).find(c => t >= c.start && t < c.end); if (!chunk) return;
      wi = chunk.words.findLastIndex(w => w.s <= t); if (wi < 0) return;
    }
    live.add(o.id);
    let n = layerEls.get(o.id);
    if (!n || n.dataset.type !== o.type) {
      n?.remove();
      n = el("div", { class: "layer " + (o.type === "caption" ? "text" : o.type), "data-id": o.id, "data-type": o.type });
      if (o.type === "image") n.append(el("img", { alt: "" })); else n.append(el("span"));
      const handle = el("div", { class: "handle", title: "Arraste para redimensionar" });
      handle.addEventListener("pointerdown", e => resizeLayer(e, o.id));
      n.append(handle);
      n.addEventListener("wheel", e => { if (state.selected?.id === o.id) { e.preventDefault(); scaleLayer(o.id, Math.exp(-e.deltaY * 0.0015)); } }, { passive: false });
      n.addEventListener("pointerdown", e => dragLayer(e, o.id));
      box.append(n); layerEls.set(o.id, n);
    }
    n.style.zIndex = 10 + z;
    n.classList.toggle("sel", state.selected?.id === o.id);
    const st = overlayStateAt(o, t);
    const { inD, outD, animIn, animOut } = o.type === "caption" ? { inD: 0, outD: 0 } : animWindow(o);
    const pin = inD ? clamp((t - o.start) / inD, 0, 1) : 1, pout = outD ? clamp((o.end - t) / outD, 0, 1) : 1;
    let alpha = st.opacity, dx = 0, dy = 0, sc = st.scale;
    const slide = { "slide-up": [0, 0.05 * H], "slide-down": [0, -0.05 * H], "slide-left": [0.08 * W, 0], "slide-right": [-0.08 * W, 0] };
    if (pin < 1) {
      if (animIn === "fade") alpha *= pin;
      else if (slide[animIn]) { alpha *= Math.min(1, pin / 0.6); dx += slide[animIn][0] * (1 - pin); dy += slide[animIn][1] * (1 - pin); }
      else if (animIn === "pop") { alpha *= Math.min(1, pin / 0.4); sc *= pin < 0.65 ? 0.3 + 0.82 * pin / 0.65 : 1.12 - 0.12 * (pin - 0.65) / 0.35; }
    }
    if (pout < 1) {
      if (animOut === "fade") alpha *= pout;
      else if (slide[animOut]) { alpha *= Math.min(1, pout / 0.6); dx -= slide[animOut][0] * (1 - pout); dy -= slide[animOut][1] * (1 - pout); }
      else if (animOut === "pop") { alpha *= Math.min(1, pout / 0.5); sc *= 1 - 0.8 * (1 - pout); }
    }
    const anchor = o.type === "text" && o.align === "left" ? "0%" : o.type === "text" && o.align === "right" ? "-100%" : "-50%";
    n.style.left = (st.x * W) + "px"; n.style.top = (st.y * H) + "px"; n.style.opacity = alpha;
    n.style.transform = "translate(" + dx + "px," + dy + "px) translate(" + anchor + ",-50%) rotate(" + st.rotation + "deg) scale(" + sc + ")";
    if (o.type === "image") {
      const m = media(o.mediaId); const img = n.firstChild;
      if (m && img.dataset.src !== m.fileUrl) { img.src = m.fileUrl; img.dataset.src = m.fileUrl; }
      n.style.width = (o.width * W) + "px";
      return;
    }
    const f = fontById(o.font), em = o.size * H, span = n.firstChild;
    styleText(n, span, o, em, f);
    n.style.whiteSpace = "pre-wrap"; n.style.width = "max-content"; n.style.maxWidth = (0.8 * W) + "px";
    if (o.type === "caption") {
      const up = w => o.uppercase ? w.toLocaleUpperCase("pt-BR") : w;
      const key = chunk.start + ":" + wi + ":" + o.mode + o.highlight + o.color;
      if (span.dataset.key !== key) {
        span.dataset.key = key; span.textContent = "";
        let len = 0;
        const words = o.mode === "word" ? [chunk.words[wi]] : chunk.words;
        words.forEach((w, j) => {
          const idx = o.mode === "word" ? wi : j;
          if (j > 0) { if (len + w.w.length > 16) { span.append(document.createElement("br")); len = 0; } else span.append(" "); }
          len += w.w.length + 1;
          const active = idx === wi, past = idx < wi;
          const s2 = el("span", {}, up(w.w));
          if (active || (o.mode === "karaoke" && past)) s2.style.color = o.highlight;
          if (active && (o.mode === "pop" || o.mode === "word")) { s2.style.display = "inline-block"; s2.animate([{ transform: "scale(" + (o.mode === "word" ? 0.7 : 1.25) + ")" }, { transform: "scale(1)" }], { duration: 120 }); }
          span.append(s2);
        });
      }
      return;
    }
    let text = o.uppercase ? o.text.toLocaleUpperCase("pt-BR") : o.text;
    if (animIn === "typewriter" && pin < 1) text = [...text].slice(0, Math.floor([...text].length * pin)).join("");
    if (span.textContent !== text) span.textContent = text;
  });
  for (const [id, n] of layerEls) if (!live.has(id)) { n.remove(); layerEls.delete(id); }
}
function upsertKf(o, t, values) {
  o.kf = o.kf || [];
  const rel = r3(clamp(t - o.start, 0, o.end - o.start));
  let k = o.kf.find(k => Math.abs(k.t - rel) < 0.02);
  if (!k) { k = { t: rel, ease: "inout", ...overlayStateAt(o, t) }; delete k.t0; o.kf.push(k); o.kf.sort((a, b) => a.t - b.t); k.t = rel; }
  Object.assign(k, values);
  return k;
}
function dragLayer(e, id) {
  if (e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  const o = P().overlays.find(x => x.id === id); if (!o) return;
  pause();
  state.selected = { type: "overlay", id }; renderInspector(); renderTimeline();
  const box = $("#layers").getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY, before = snapshot();
  const st0 = overlayStateAt(o, state.t);
  let moved = false;
  const mv = ev => {
    moved = true;
    let nx = r3(clamp(st0.x + (ev.clientX - x0) / box.width, -0.5, 1.5)), ny = r3(clamp(st0.y + (ev.clientY - y0) / box.height, -0.5, 1.5));
    const sx = Math.abs(nx - 0.5) < 0.012, sy = Math.abs(ny - 0.5) < 0.012;
    if (sx) nx = 0.5; if (sy) ny = 0.5;
    guide("v", sx); guide("h", sy);
    if (o.kf?.length) upsertKf(o, state.t, { x: nx, y: ny }); else { o.x = nx; o.y = ny; }
    renderLayers(state.t);
  };
  const up = () => {
    window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
    guide("v", false); guide("h", false);
    if (moved) { state.undo.push(before); state.redo = []; changed(); }
  };
  window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
}
function guide(axis, on) {
  const box = $("#layers"); let g = box.querySelector(".guide." + axis);
  if (!g) { g = el("div", { class: "guide " + axis }); box.append(g); }
  g.style.display = on ? "block" : "none";
}
// text size / image width, changed with the corner handle or the mouse wheel / trackpad
function applyScale(o, ratio) {
  if (o.type === "image") o.width = r3(clamp(o.width * ratio, 0.03, 1.5));
  else o.size = r3(clamp(o.size * ratio, 0.015, 0.3));
}
function scaleLayer(id, ratio) {
  const o = P().overlays.find(x => x.id === id); if (!o) return;
  clearTimeout(scaleLayer.t);
  if (!scaleLayer.before) scaleLayer.before = snapshot();
  applyScale(o, ratio); renderLayers(state.t); renderInspector();
  scaleLayer.t = setTimeout(() => { state.undo.push(scaleLayer.before); state.redo = []; scaleLayer.before = null; changed(); }, 300);
}
function resizeLayer(e, id) {
  if (e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  const o = P().overlays.find(x => x.id === id); if (!o) return;
  pause();
  const n = layerEls.get(id), r = n.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const d0 = Math.hypot(e.clientX - cx, e.clientY - cy) || 1, before = snapshot();
  const base = o.type === "image" ? o.width : o.size;
  const mv = ev => {
    const ratio = Math.hypot(ev.clientX - cx, ev.clientY - cy) / d0;
    if (o.type === "image") o.width = r3(clamp(base * ratio, 0.03, 1.5)); else o.size = r3(clamp(base * ratio, 0.015, 0.3));
    renderLayers(state.t); renderInspector();
  };
  const up = () => {
    window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
    state.undo.push(before); state.redo = []; changed();
  };
  window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
}
function syncAudio(t, playing) {
  const p = P();
  const live = new Set();
  for (const tr of p.tracks) {
    const m = media(tr.mediaId); if (!m) continue;
    live.add(tr.id);
    let a = audios.get(tr.id);
    if (!a) { a = new Audio(); a.preload = "auto"; audios.set(tr.id, a); }
    if (a.dataset.src !== m.fileUrl) { a.dataset.src = m.fileUrl; a.src = m.fileUrl; }
    const inside = t >= tr.start && t < tr.start + (tr.out - tr.in);
    const local = tr.in + (t - tr.start);
    let vol = clamp(tr.volume, 0, 1);
    if (tr.fadeIn > 0 && local - tr.in < tr.fadeIn) vol *= (local - tr.in) / tr.fadeIn;
    if (tr.fadeOut > 0 && tr.out - local < tr.fadeOut) vol *= Math.max(0, (tr.out - local) / tr.fadeOut);
    a.volume = clamp(vol, 0, 1);
    if (playing && inside) {
      if (a.paused || Math.abs(a.currentTime - local) > 0.2) { try { a.currentTime = local; } catch {} }
      if (a.paused) a.play().catch(() => {});
    } else if (!a.paused) a.pause();
  }
  for (const [id, a] of audios) if (!live.has(id)) { a.pause(); audios.delete(id); }
}
function tick() {
  if (!state.playing) return;
  const t = clockBase + (performance.now() - clockT0) / 1000;
  if (t >= total()) { state.t = total(); pause(); renderPlayhead(); return; }
  state.t = t; applyFrame(t, true); renderPlayhead(); followPlayhead();
  raf = requestAnimationFrame(tick);
}
function play() {
  if (!P() || !P().clips.length) return;
  if (state.t >= total() - 0.01) state.t = 0;
  state.playing = true; clockBase = state.t; clockT0 = performance.now();
  $("#playButton").textContent = "❚❚"; cancelAnimationFrame(raf); raf = requestAnimationFrame(tick);
}
function pause() {
  state.playing = false; cancelAnimationFrame(raf); $("#playButton").textContent = "▶";
  vids.forEach(v => v.pause()); for (const a of audios.values()) a.pause();
}
function seek(t) {
  state.t = clamp(t, 0, total());
  if (state.playing) { clockBase = state.t; clockT0 = performance.now(); }
  applyFrame(state.t, state.playing); renderPlayhead();
}

/* ---------------- timeline rendering ---------------- */
const X = s => s * state.zoom;
function fitZoom() {
  const w = $("#tlScroll").clientWidth - 30;
  state.zoom = clamp(w / Math.max(total(), 8), 10, 600); $("#zoomRange").value = Math.round(state.zoom);
}
function renderRuler(width) {
  const r = $("#ruler"); r.textContent = "";
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60];
  const major = steps.find(s => X(s) >= 70) || 60;
  const minor = major / (major >= 2 ? 4 : 5);
  const end = width / state.zoom;
  for (let s = 0; s <= end; s += minor) {
    const isMajor = Math.abs(s / major - Math.round(s / major)) < 1e-6;
    r.append(el("div", { class: "tick" + (isMajor ? "" : " minor"), style: "left:" + X(s) + "px" }, isMajor ? tc(s).replace(/^00:/, "") : ""));
  }
}
function block(cls, left, width, label, item, type) {
  const m = media(item.mediaId);
  const b = el("div", { class: "block " + cls + (state.selected?.id === item.id ? " sel" : ""), style: "left:" + left + "px;width:" + Math.max(6, width) + "px", "data-id": item.id },
    el("div", { class: "bg", style: m?.thumbUrl ? "background-image:url('" + m.thumbUrl + "')" : "" }),
    el("span", { class: "lbl" }, label),
    el("div", { class: "h l", "data-h": "l" }), el("div", { class: "h r", "data-h": "r" }));
  if (type === "clip" && item.speed && item.speed !== 1) b.append(el("span", { class: "spd" }, item.speed + "×"));
  b.addEventListener("pointerdown", e => startDrag(e, type, item));
  return b;
}
function renderTimeline() {
  const p = P(); if (!p) return;
  const tracksEnd = Math.max(p.tracks.reduce((s, t) => Math.max(s, t.start + t.out - t.in), 0), p.overlays.reduce((s, o) => Math.max(s, o.end), 0));
  const width = Math.max($("#tlScroll").clientWidth, X(Math.max(total(), tracksEnd) + 5));
  $("#tlContent").style.width = width + "px";
  renderRuler(width);
  const lv = $("#laneVideo"); lv.textContent = "";
  const starts = clipStarts();
  p.clips.forEach((c, i) => {
    const m = media(c.mediaId);
    const b = block("clip", X(starts[i]), X(clipLen(c)), (m?.name || "mídia ausente") + " · " + clipLen(c).toFixed(2) + "s", c, "clip");
    for (const k of c.cam || []) b.append(el("i", { class: "kfd", style: "left:" + (X(k.t) - 4) + "px", title: "câmera " + k.t.toFixed(2) + "s" }));
    lv.append(b);
  });
  for (const bt of state.beats || []) $("#ruler").append(el("i", { class: "beat", style: "left:" + X(bt) + "px" }));
  for (const lane of Object.values(ROLE_LANE)) $(lane).textContent = "";
  for (const t of p.tracks) {
    const m = media(t.mediaId);
    $(ROLE_LANE[t.role]).append(block(t.role, X(t.start), X(t.out - t.in), (m?.name || "áudio ausente"), t, "track"));
  }
  const lo = $("#laneOverlay"); lo.textContent = "";
  const rowEnd = [];
  [...p.overlays].sort((a, b) => a.start - b.start).forEach(o => {
    let row = rowEnd.findIndex(e => o.start >= e - 1e-6); if (row < 0) { row = rowEnd.length; rowEnd.push(-1); }
    rowEnd[row] = o.end;
    const label = o.type === "text" ? "T  " + (o.text || "").replace(/\s+/g, " ") : o.type === "caption" ? "💬 Legendas · " + o.words.length + " palavras" : "🖼 " + (media(o.mediaId)?.name || "imagem");
    const b = block("overlay" + (o.type === "image" ? " img" : o.type === "caption" ? " cap" : ""), X(o.start), X(o.end - o.start), label, o, "overlay");
    b.style.top = (4 + row * 23) + "px";
    for (const k of o.kf || []) b.append(el("i", { class: "kfd", style: "left:" + (X(k.t) - 4) + "px", title: "keyframe " + k.t.toFixed(2) + "s" }));
    lo.append(b);
  });
  const lh = Math.max(52, rowEnd.length * 23 + 6) + "px";
  lo.style.height = lh; $("#labOverlay").style.height = lh;
}
function renderPlayhead() {
  $("#playhead").style.left = X(state.t) + "px";
  $("#tcNow").textContent = tc(state.t); $("#tcTotal").textContent = tc(total());
}
function followPlayhead() {
  const sc = $("#tlScroll"), x = X(state.t);
  if (x > sc.scrollLeft + sc.clientWidth - 60) sc.scrollLeft = x - 120;
  else if (x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 60);
}

/* ---------------- dragging (move, trim, reorder) ---------------- */
function snapPoints(excludeId) {
  const pts = [0, state.t, total(), ...clipStarts()];
  for (const t of P().tracks) if (t.id !== excludeId) pts.push(t.start, t.start + t.out - t.in);
  for (const o of P().overlays) if (o.id !== excludeId) pts.push(o.start, o.end);
  if (state.beats) pts.push(...state.beats);
  return pts;
}
function snap(sec, excludeId) {
  if (!$("#snapToggle").checked) return sec;
  const tol = 7 / state.zoom; let best = sec, d = tol;
  for (const p of snapPoints(excludeId)) if (Math.abs(p - sec) < d) { d = Math.abs(p - sec); best = p; }
  return best;
}
function startDrag(e, type, item) {
  if (e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  const handle = e.target.dataset?.h || null;
  state.selected = { type, id: item.id }; renderInspector();
  document.querySelectorAll(".block.sel").forEach(n => n.classList.remove("sel"));
  e.currentTarget.classList.add("sel");
  const before = snapshot(); const x0 = e.clientX; const orig = { ...item };
  const m = media(item.mediaId); const f = frameDur();
  const maxSrc = m?.kind === "image" ? 60 : (m?.duration ?? item.out);
  let moved = false, dropIndex = null;
  const node = e.currentTarget;
  const onMove = ev => {
    const dx = (ev.clientX - x0) / state.zoom;
    if (Math.abs(ev.clientX - x0) > 3) moved = true;
    if (!moved) return;
    if (type === "clip") {
      const sp = orig.speed || 1;
      if (handle === "l" && m?.kind !== "image") item.in = r3(clamp(orig.in + dx * sp, 0, orig.out - f));
      else if (handle === "r" || (handle === "l" && m?.kind === "image")) item.out = r3(clamp(orig.out + (handle === "l" ? -dx : dx) * sp, orig.in + f, maxSrc));
      else { // reorder
        node.classList.add("ghosting");
        const rect = $("#laneVideo").getBoundingClientRect();
        const sec = (ev.clientX - rect.left) / state.zoom;
        const starts = clipStarts(); dropIndex = P().clips.length;
        for (let i = 0; i < starts.length; i++) if (sec < starts[i] + clipLen(P().clips[i]) / 2) { dropIndex = i; break; }
        const mk = $("#dropMarker"); mk.style.display = "block";
        mk.style.left = X(dropIndex < starts.length ? starts[dropIndex] : total()) + "px";
        return;
      }
    } else if (type === "overlay") {
      const len = orig.end - orig.start;
      if (item.type === "caption") {
        const start = r3(Math.max(0, snap(orig.start + dx, item.id))), d = start - orig.start;
        item.words = orig.words.map(w => ({ ...w, s: r3(w.s + d), e: r3(w.e + d) }));
        item.start = start; item.end = r3(orig.end + d);
      } else if (handle === "l") item.start = r3(clamp(snap(orig.start + dx, item.id), 0, orig.end - 0.05));
      else if (handle === "r") item.end = r3(Math.max(orig.start + 0.05, snap(orig.end + dx, item.id)));
      else {
        let start = Math.max(0, orig.start + dx);
        const sS = snap(start, item.id), sE = snap(start + len, item.id) - len;
        start = Math.abs(sS - start) <= Math.abs(sE - start) ? sS : sE;
        item.start = r3(Math.max(0, start)); item.end = r3(item.start + len);
      }
    } else {
      if (handle === "l") {
        const nin = clamp(orig.in + dx, 0, orig.out - 0.05);
        item.in = r3(nin); item.start = r3(Math.max(0, orig.start + (nin - orig.in)));
      } else if (handle === "r") item.out = r3(clamp(orig.out + dx, orig.in + 0.05, maxSrc));
      else {
        let start = Math.max(0, orig.start + dx);
        const sEnd = snap(start + orig.out - orig.in, item.id) - (orig.out - orig.in);
        const sStart = snap(start, item.id);
        start = Math.abs(sStart - start) <= Math.abs(sEnd - start) ? sStart : sEnd;
        item.start = r3(Math.max(0, start));
        const laneEl = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".lane");
        if (laneEl && ["music", "sfx", "voice"].includes(laneEl.dataset.lane)) item.role = laneEl.dataset.lane;
      }
    }
    renderTimeline(); renderPlayhead(); renderInspector();
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", onUp);
    $("#dropMarker").style.display = "none";
    if (!moved) { renderAll(); return; }
    if (type === "clip" && !handle && dropIndex !== null) {
      const from = P().clips.findIndex(c => c.id === item.id);
      if (from === dropIndex || from + 1 === dropIndex) { renderAll(); return; }
      state.undo.push(before); state.redo = [];
      const [c] = P().clips.splice(from, 1); P().clips.splice(dropIndex > from ? dropIndex - 1 : dropIndex, 0, c);
      return changed();
    }
    state.undo.push(before); state.redo = []; changed(); applyFrame(state.t, state.playing);
  };
  window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", onUp);
}

/* ---------------- inspector ---------------- */
function numField(label, value, onchange, { step = 0.01, min = 0, max } = {}) {
  const input = el("input", { type: "number", step, min, ...(max !== undefined ? { max } : {}), value: r3(value) });
  input.addEventListener("change", () => { const v = Number(input.value); if (Number.isFinite(v)) onchange(v); });
  return el("div", { class: "field" }, el("label", {}, label), el("div", { class: "row" }, input));
}
function rangeField(label, value, onchange, { min = 0, max = 1, step = 0.01, fmt = v => Math.round(v * 100) + "%" } = {}) {
  const out = el("output", {}, fmt(value));
  const input = el("input", { type: "range", min, max, step, value });
  let before = null;
  input.addEventListener("pointerdown", () => (before = snapshot()));
  input.addEventListener("input", () => { out.textContent = fmt(Number(input.value)); onchange(Number(input.value), true); });
  input.addEventListener("change", () => { if (before) { state.undo.push(before); state.redo = []; before = null; } changed(); });
  return el("div", { class: "field" }, el("label", {}, label), el("div", { class: "row" }, input, out));
}
function selectField(label, value, options, onchange) {
  const s = el("select", {}, ...options.map(([v, t]) => el("option", { value: v, ...(String(v) === String(value) ? { selected: true } : {}) }, t)));
  s.addEventListener("change", () => onchange(s.value));
  return el("div", { class: "field" }, el("label", {}, label), s);
}
function colorField(label, value, onchange) {
  const input = el("input", { type: "color", value });
  input.addEventListener("change", () => onchange(input.value));
  return el("div", { class: "field" }, el("label", {}, label), input);
}
function checkField(label, value, onchange) {
  const input = el("input", { type: "checkbox", ...(value ? { checked: true } : {}) });
  input.addEventListener("change", () => onchange(input.checked));
  return el("label", { class: "chk" }, input, label);
}
function overlayInspector(box, o) {
  const edit = fn => commit(fn);
  const live = (fn) => (v, isLive) => { fn(v); if (isLive) renderLayers(state.t); };
  if (o.type === "caption") return captionInspector(box, o, edit, live);
  box.append(el("h3", {}, o.type === "text" ? "Texto" : "Imagem"), el("div", { class: "sub" }, tc(o.start) + " → " + tc(o.end)));
  if (o.type === "text") {
    const ta = el("textarea", { rows: 3 }); ta.value = o.text;
    ta.addEventListener("input", () => { o.text = ta.value; renderLayers(state.t); });
    ta.addEventListener("change", () => edit(() => { o.text = ta.value.slice(0, 300) || " "; }));
    box.append(el("div", { class: "field" }, el("label", {}, "Texto"), ta));
    box.append(selectField("Fonte", o.font, state.fonts.map(f => [f.id, f.label]), v => edit(() => { o.font = v; })));
    box.append(rangeField("Tamanho", o.size, live(v => { o.size = v; }), { min: 0.015, max: 0.2, step: 0.001, fmt: v => Math.round(v * 1000) / 10 + "%" }));
    box.append(el("div", { class: "grid2" }, colorField("Cor", o.color, v => edit(() => { o.color = v; })),
      o.box ? colorField("Cor da caixa", o.boxColor, v => edit(() => { o.boxColor = v; })) : colorField("Contorno", o.stroke, v => edit(() => { o.stroke = v; }))));
    if (!o.box) box.append(rangeField("Espessura do contorno", o.strokeWidth, live(v => { o.strokeWidth = v; }), { min: 0, max: 0.25, step: 0.005, fmt: v => Math.round(v * 100) + "" }));
    box.append(el("div", { class: "btnrow" },
      checkField("Caixa de fundo", o.box, v => edit(() => { o.box = v; })),
      checkField("Sombra", o.shadow, v => edit(() => { o.shadow = v; })),
      checkField("MAIÚSCULAS", o.uppercase, v => edit(() => { o.uppercase = v; }))));
    box.append(selectField("Alinhamento", o.align, [["center", "Centro"], ["left", "Esquerda"], ["right", "Direita"]], v => edit(() => { o.align = v; })));
    if (!o.box) {
      box.append(rangeField("Glow (brilho)", o.glowSize || 0, live(v => { o.glowSize = v; }), { min: 0, max: 1, step: 0.01 }));
      if (o.glowSize > 0) box.append(colorField("Cor do glow", o.glowColor || "#ffd84d", v => edit(() => { o.glowColor = v; })));
    }
  } else {
    box.append(rangeField("Largura", o.width, live(v => { o.width = v; }), { min: 0.03, max: 1.5, step: 0.005 }));
  }
  const st = overlayStateAt(o, clamp(state.t, o.start, o.end));
  const kfOn = o.kf?.length > 0;
  const setProp = (k, v) => { if (kfOn || k === "scale" || k === "rotation") upsertKf(o, clamp(state.t, o.start, o.end), { [k]: v }); else o[k] = v; };
  box.append(rangeField("Opacidade", st.opacity, live(v => setProp("opacity", v))));
  box.append(el("div", { class: "grid2" },
    rangeField("Posição X", st.x, live(v => setProp("x", v)), { min: -0.2, max: 1.2, step: 0.005 }),
    rangeField("Posição Y", st.y, live(v => setProp("y", v)), { min: -0.2, max: 1.2, step: 0.005 })));
  box.append(el("div", { class: "grid2" },
    rangeField("Escala ◆", st.scale, live(v => setProp("scale", v)), { min: 0.1, max: 4, step: 0.01, fmt: v => Math.round(v * 100) + "%" }),
    rangeField("Rotação ◆", st.rotation, live(v => setProp("rotation", v)), { min: -180, max: 180, step: 1, fmt: v => Math.round(v) + "°" })));
  keyframeSection(box, o.kf || [], o.start, k => edit(() => { o.kf = (o.kf || []).filter(x => x !== k); if (!o.kf.length) delete o.kf; }),
    () => edit(() => { upsertKf(o, clamp(state.t, o.start, o.end), {}); }), () => edit(() => { delete o.kf; }));
  box.append(el("div", { class: "btnrow" },
    el("button", { onclick: () => edit(() => { o.x = 0.5; }) }, "Centralizar X"),
    el("button", { onclick: () => edit(() => { o.y = 0.15; }) }, "Topo"),
    el("button", { onclick: () => edit(() => { o.y = 0.5; }) }, "Meio"),
    el("button", { onclick: () => edit(() => { o.y = 0.82; }) }, "Base")));
  box.append(el("div", { class: "sec" }, "TEMPO E ANIMAÇÃO"));
  box.append(el("div", { class: "grid2" },
    numField("Início (s)", o.start, v => edit(() => { o.start = r3(clamp(v, 0, o.end - 0.05)); })),
    numField("Fim (s)", o.end, v => edit(() => { o.end = r3(Math.max(o.start + 0.05, v)); }))));
  box.append(el("div", { class: "btnrow" },
    el("button", { onclick: () => edit(() => { const d = o.end - o.start; o.start = r3(state.t); o.end = r3(state.t + d); }) }, "Começar no playhead"),
    el("button", { onclick: () => edit(() => { o.end = r3(Math.max(o.start + 0.05, state.t)); }) }, "Terminar no playhead")));
  const animOpts = Object.entries(ANIM_NAMES).filter(([k]) => o.type === "text" || k !== "typewriter");
  box.append(selectField("Entrada", o.animIn, animOpts, v => edit(() => { o.animIn = v; })));
  box.append(selectField("Saída", o.animOut, animOpts.filter(([k]) => k !== "typewriter"), v => edit(() => { o.animOut = v; })));
  box.append(el("div", { class: "btnrow" }, el("button", { onclick: split }, "✂ Dividir"), el("button", { onclick: duplicateSelected }, "Duplicar"), el("button", { class: "danger", onclick: deleteSelected }, "Apagar")));
}
function keyframeSection(box, kf, origin, onDelete, onAdd, onClear) {
  box.append(el("div", { class: "sec" }, "KEYFRAMES ◆"));
  const list = el("div", { class: "kflist" });
  const here = kf.find(k => Math.abs(origin + k.t - state.t) < 0.02);
  kf.forEach(k => list.append(el("button", { class: k === here ? "on" : "", title: "Ir para " + k.t.toFixed(2) + " s", onclick: () => { pause(); seek(origin + k.t); renderInspector(); } }, "◆ " + (origin + k.t).toFixed(2) + "s")));
  if (!kf.length) list.append(el("span", { class: "muted" }, "Sem keyframes: a camada fica parada (use as animações de entrada/saída)."));
  box.append(list);
  box.append(el("div", { class: "btnrow" }, el("button", { onclick: onAdd }, "◆ Keyframe no playhead"),
    here ? el("button", { class: "danger", onclick: () => onDelete(here) }, "Apagar este ◆") : null,
    kf.length ? el("button", { onclick: onClear }, "Limpar ◆") : null));
  if (here) box.append(selectField("Suavização até este ◆", here.ease || "inout", [["inout", "Suave (entra e sai)"], ["out", "Desacelera"], ["in", "Acelera"], ["linear", "Linear"]], v => commit(() => { here.ease = v; })));
  box.append(el("div", { class: "hint" }, "Mova o playhead, ajuste posição/escala/rotação (ou arraste na prévia): o ◆ é criado ou atualizado nesse instante."));
}
const CAPTION_MODES = [["highlight", "Destaca a palavra falada"], ["pop", "Palavra salta (pop)"], ["word", "Uma palavra por vez"], ["karaoke", "Karaokê (vai pintando)"]];
function captionInspector(box, o, edit, live) {
  box.append(el("h3", {}, "Legendas"), el("div", { class: "sub" }, o.words.length + " palavras · " + tc(o.start) + " → " + tc(o.end)));
  const ta = el("textarea", { rows: 5 }); ta.value = o.words.map(w => w.w).join(" ");
  ta.addEventListener("change", () => edit(() => {
    const neu = ta.value.split(/\s+/).filter(Boolean).slice(0, 3000); if (!neu.length) return;
    if (neu.length === o.words.length) o.words = o.words.map((w, i) => ({ ...w, w: neu[i] }));
    else { // re-spread the new words over the same timeline slots
      const old = o.words, n = neu.length;
      o.words = neu.map((w, i) => { const a = old[Math.floor(i * old.length / n)], b = old[Math.min(old.length - 1, Math.floor(((i + 1) * old.length - 1) / n))]; return { w, s: a.s, e: Math.max(b.e, a.s + 0.05) }; });
    }
  }));
  box.append(el("div", { class: "field" }, el("label", {}, "Texto (corrija as palavras; o tempo é mantido)"), ta));
  box.append(selectField("Estilo", o.mode, CAPTION_MODES, v => edit(() => { o.mode = v; })));
  box.append(rangeField("Palavras por bloco", o.group, live(v => { o.group = Math.round(v); }), { min: 1, max: 8, step: 1, fmt: v => String(Math.round(v)) }));
  box.append(selectField("Fonte", o.font, state.fonts.map(f => [f.id, f.label]), v => edit(() => { o.font = v; })));
  box.append(rangeField("Tamanho", o.size, live(v => { o.size = v; }), { min: 0.02, max: 0.15, step: 0.001, fmt: v => Math.round(v * 1000) / 10 + "%" }));
  box.append(el("div", { class: "grid2" }, colorField("Cor", o.color, v => edit(() => { o.color = v; })), colorField("Destaque", o.highlight, v => edit(() => { o.highlight = v; }))));
  box.append(el("div", { class: "grid2" }, colorField("Contorno", o.stroke, v => edit(() => { o.stroke = v; })),
    rangeField("Espessura", o.strokeWidth, live(v => { o.strokeWidth = v; }), { min: 0, max: 0.25, step: 0.005, fmt: v => Math.round(v * 100) + "" })));
  box.append(rangeField("Glow", o.glowSize || 0, live(v => { o.glowSize = v; }), { min: 0, max: 1, step: 0.01 }));
  if (o.glowSize > 0) box.append(colorField("Cor do glow", o.glowColor, v => edit(() => { o.glowColor = v; })));
  box.append(rangeField("Posição vertical", o.y, live(v => { o.y = v; }), { min: 0.05, max: 0.95, step: 0.005 }));
  box.append(el("div", { class: "btnrow" }, checkField("MAIÚSCULAS", o.uppercase, v => edit(() => { o.uppercase = v; })), checkField("Sombra", o.shadow, v => edit(() => { o.shadow = v; }))));
  box.append(el("div", { class: "btnrow" }, el("button", { class: "danger", onclick: deleteSelected }, "Apagar legendas")));
}
function cameraInspector(box, it, start) {
  const len = clipLen(it), lt = clamp(state.t - start, 0, len), inside = state.t >= start - 1e-6 && state.t <= start + len + 1e-6;
  const edit = fn => commit(fn);
  box.append(el("div", { class: "sec" }, "CÂMERA E MOVIMENTO"));
  const preset = (name, cam) => el("button", { onclick: () => edit(() => { it.cam = cam; }) }, name);
  box.append(el("div", { class: "presets" },
    preset("Zoom in lento", [{ t: 0, zoom: 1, x: 0, y: 0, rotation: 0, ease: "inout" }, { t: r3(len), zoom: 1.2, x: 0, y: 0, rotation: 0, ease: "inout" }]),
    preset("Zoom out", [{ t: 0, zoom: 1.25, x: 0, y: 0, rotation: 0, ease: "inout" }, { t: r3(len), zoom: 1, x: 0, y: 0, rotation: 0, ease: "out" }]),
    preset("Punch-in", [{ t: 0, zoom: 1, x: 0, y: 0, rotation: 0, ease: "linear" }, { t: r3(Math.min(0.18, len)), zoom: 1.3, x: 0, y: 0, rotation: 0, ease: "out" }]),
    preset("Pan →", [{ t: 0, zoom: 1.2, x: -0.07, y: 0, rotation: 0, ease: "inout" }, { t: r3(len), zoom: 1.2, x: 0.07, y: 0, rotation: 0, ease: "inout" }]),
    preset("Giro", [{ t: 0, zoom: 1.25, x: 0, y: 0, rotation: -4, ease: "inout" }, { t: r3(len), zoom: 1.25, x: 0, y: 0, rotation: 4, ease: "inout" }])));
  const cs = camStateAt(it, lt);
  const upsert = (k, v, isLive) => {
    if (!inside) return toast("Coloque o playhead dentro deste clipe.");
    it.cam = it.cam || [];
    let kf = it.cam.find(c => Math.abs(c.t - lt) < 0.02);
    if (!kf) { const s0 = camStateAt(it, lt); kf = { t: r3(lt), zoom: r3(s0.scale), x: r3(s0.x), y: r3(s0.y), rotation: r3(s0.rotation), ease: "inout" }; it.cam.push(kf); it.cam.sort((a, b) => a.t - b.t); }
    kf[k] = v; if (isLive) applyFrame(state.t, state.playing);
  };
  box.append(el("div", { class: "grid2" },
    rangeField("Zoom ◆", cs.scale, (v, l) => upsert("zoom", r3(v), l), { min: 1, max: 3, step: 0.01, fmt: v => Math.round(v * 100) + "%" }),
    rangeField("Rotação ◆", cs.rotation, (v, l) => upsert("rotation", r3(v), l), { min: -20, max: 20, step: 0.5, fmt: v => v + "°" })));
  box.append(el("div", { class: "grid2" },
    rangeField("Pan X ◆", cs.x, (v, l) => upsert("x", r3(v), l), { min: -0.4, max: 0.4, step: 0.005 }),
    rangeField("Pan Y ◆", cs.y, (v, l) => upsert("y", r3(v), l), { min: -0.4, max: 0.4, step: 0.005 })));
  const camKf = (it.cam || []).map(k => ({ ...k }));
  keyframeSection(box, it.cam || [], start, k => edit(() => { it.cam = it.cam.filter(x => x !== k); if (!it.cam.length) delete it.cam; }),
    () => { if (!inside) return toast("Coloque o playhead dentro deste clipe."); edit(() => upsert("ease", "inout")); }, () => edit(() => { delete it.cam; }));
  void camKf;
  box.append(rangeField("Tremida (câmera na mão)", it.shake || 0, (v, l) => { if (v > 0) it.shake = r3(v); else delete it.shake; if (l) applyFrame(state.t, state.playing); }, { min: 0, max: 1, step: 0.01 }));
  box.append(checkField("Motion blur (rastro de movimento)", it.motionBlur, v => edit(() => { if (v) it.motionBlur = true; else delete it.motionBlur; })));
}
const STYLE_PRESETS = {
  viral: { label: "Viral amarelo", font: "poppinsblack", color: "#ffffff", highlight: "#f5d90a", stroke: "#000000", strokeWidth: 0.09, glowSize: 0, filter: "vivid" },
  neon: { label: "Neon glow", font: "anton", color: "#ffffff", highlight: "#00e5ff", stroke: "#001a26", strokeWidth: 0.05, glowSize: 0.6, glowColor: "#00e5ff", filter: "cool" },
  spotify: { label: "Spotify verde", font: "archivo", color: "#ffffff", highlight: "#1ed760", stroke: "#000000", strokeWidth: 0.06, glowSize: 0.4, glowColor: "#1ed760", filter: "cinema" },
  clean: { label: "Clean branco", font: "poppins", color: "#ffffff", highlight: "#ffffff", stroke: "#000000", strokeWidth: 0, glowSize: 0, filter: "none" },
  mot: { label: "Motivacional P&B", font: "bebas", color: "#ffffff", highlight: "#ff3b30", stroke: "#000000", strokeWidth: 0.05, glowSize: 0.3, glowColor: "#ffffff", filter: "bw" },
  elegante: { label: "Elegante serifada", font: "dmserif", color: "#ffffff", highlight: "#f3d9a4", stroke: "#000000", strokeWidth: 0, glowSize: 0, filter: "none" },
  quente: { label: "Receita quente", font: "anton", color: "#ffffff", highlight: "#ffb020", stroke: "#3a1a00", strokeWidth: 0.08, glowSize: 0.25, glowColor: "#ffb020", filter: "warm" }
};
function applyStylePreset(id) {
  const ps = STYLE_PRESETS[id]; if (!ps) return;
  commit(() => {
    for (const o of P().overlays) {
      if (o.type === "image") continue;
      Object.assign(o, { font: ps.font, color: ps.color, stroke: ps.stroke, strokeWidth: ps.strokeWidth, glowSize: ps.glowSize, ...(ps.glowColor ? { glowColor: ps.glowColor } : {}) });
      if (o.type === "caption") o.highlight = ps.highlight;
    }
    for (const c of P().clips) { if (ps.filter === "none") delete c.filter; else c.filter = ps.filter; }
  });
  toast("Estilo aplicado: " + ps.label);
}
let captionPoll = 0;
async function autoCaptions() {
  if (!P()?.clips.length) return toast("Adicione clipes com fala primeiro.", true);
  await flushSave();
  try {
    const { job } = await api("/projects/" + P().id + "/captions", { method: "POST" });
    const btn = $("#captionButton"); btn.disabled = true;
    const tick = async () => {
      const { job: j } = await api("/jobs/" + job.id);
      btn.textContent = "🗣 " + j.progress + "%";
      if (j.status === "running") { captionPoll = setTimeout(tick, 1200); return; }
      btn.disabled = false; btn.textContent = "🗣 Legendas";
      if (j.status === "failed") return toast("Legendas: " + j.error, true);
      if (!j.words?.length) return toast("Não encontrei fala nos clipes.", true);
      const ps = STYLE_PRESETS.viral;
      const cap = { id: uid(), type: "caption", words: j.words, start: j.words[0].s, end: j.words[j.words.length - 1].e, x: 0.5, y: 0.72, opacity: 1,
        font: ps.font, size: 0.055, color: ps.color, highlight: ps.highlight, stroke: ps.stroke, strokeWidth: ps.strokeWidth, shadow: true, uppercase: true, glowSize: 0, glowColor: "#f5d90a", group: 3, mode: "highlight" };
      commit(() => { P().overlays.push(cap); state.selected = { type: "overlay", id: cap.id }; });
      toast(j.words.length + " palavras transcritas. Corrija o texto no painel à direita se precisar.");
    };
    tick();
  } catch (e) { toast(e.message, true); }
}
async function detectBeatsFor(m) {
  try {
    toast("Detectando batidas…");
    const r = await api("/media/" + m.id + "/beats");
    const tr = state.selected?.type === "track" ? selectedItem() : null;
    const off = tr ? tr.start - tr.in : 0;
    state.beats = r.beatTimes.map(b => r3(b + off)).filter(b => b >= 0);
    state.beatInterval = r.interval;
    renderTimeline(); renderInspector();
    toast("≈ " + Math.round(r.bpm) + " BPM · " + state.beats.length + " batidas marcadas (ímã encaixa nelas).");
  } catch (e) { toast(e.message, true); }
}
function cutClipsToBeats() {
  if (!state.beats?.length) return toast("Detecte as batidas da música primeiro.", true);
  commit(() => {
    let t = 0;
    for (const c of P().clips) {
      const sp = c.speed || 1, want = t + clipLen(c);
      const target = state.beats.reduce((best, b) => b > t + 0.15 && Math.abs(b - want) < Math.abs(best - want) ? b : best, want);
      const m = media(c.mediaId);
      const maxOut = m?.kind === "image" ? 60 : (m?.duration ?? c.out);
      c.out = r3(clamp(c.in + (target - t) * sp, c.in + frameDur(), maxOut));
      t += clipLen(c);
    }
  });
  toast("Cortes encaixados na batida.");
}
function clipLookInspector(box, it) {
  const edit = fn => commit(fn);
  box.append(el("div", { class: "sec" }, "COR E TRANSIÇÃO"));
  box.append(selectField("Filtro", it.filter || "none", Object.entries(FILTER_NAMES), v => edit(() => { if (v === "none") delete it.filter; else it.filter = v; })));
  const adj = it.adjust || { brightness: 0, contrast: 1, saturation: 1 };
  const setAdj = (k, v, isLive) => { it.adjust = { ...adj, ...(it.adjust || {}), [k]: v }; if (isLive) applyFrame(state.t, state.playing); };
  box.append(rangeField("Brilho", adj.brightness, (v, l) => setAdj("brightness", v, l), { min: -0.4, max: 0.4, step: 0.01, fmt: v => (v > 0 ? "+" : "") + Math.round(v * 100) }));
  box.append(rangeField("Contraste", adj.contrast, (v, l) => setAdj("contrast", v, l), { min: 0.5, max: 1.8, step: 0.01 }));
  box.append(rangeField("Saturação", adj.saturation, (v, l) => setAdj("saturation", v, l), { min: 0, max: 2.5, step: 0.01 }));
  if (it.adjust) box.append(el("div", { class: "btnrow" }, el("button", { onclick: () => edit(() => { delete it.adjust; }) }, "Zerar ajustes")));
  box.append(selectField("Transição de entrada", it.transition || "cut", Object.entries(TRANS_NAMES), v => edit(() => { if (v === "cut") { delete it.transition; delete it.transitionDuration; } else { it.transition = v; it.transitionDuration ??= 0.2; } })));
  if (it.transition) box.append(numField("Duração da transição (s)", it.transitionDuration || 0.2, v => edit(() => { it.transitionDuration = r3(clamp(v, 0.05, 1)); }), { step: 0.05, min: 0.05, max: 1 }));
}
function renderInspector() {
  const box = $("#inspector"); box.textContent = ""; const p = P(); if (!p) return;
  const it = selectedItem();
  const edit = fn => commit(fn);
  if (it && state.selected.type === "overlay") return overlayInspector(box, it);
  if (it && state.selected.type === "clip") {
    const m = media(it.mediaId);
    const idx = p.clips.indexOf(it);
    box.append(el("h3", {}, "Clipe " + (idx + 1)), el("div", { class: "sub" }, (m?.name || "?") + (m?.duration ? " · " + m.duration.toFixed(2) + "s" : "")));
    if (m?.kind === "image") box.append(numField("Duração (s)", it.out, v => edit(() => { it.out = r3(clamp(v, frameDur(), 60)); }), { step: 0.1, min: 0.04, max: 60 }));
    else {
      box.append(numField("Entrada (s)", it.in, v => edit(() => { it.in = r3(clamp(v, 0, it.out - frameDur())); }), { max: m?.duration }));
      box.append(numField("Saída (s)", it.out, v => edit(() => { it.out = r3(clamp(v, it.in + frameDur(), m?.duration ?? v)); }), { max: m?.duration }));
      box.append(el("div", { class: "btnrow" },
        el("button", { title: "Entrada = playhead", onclick: () => { const h = clipAt(state.t); if (h?.clip !== it) return toast("Playhead fora deste clipe."); edit(() => { it.in = r3(it.in + (state.t - h.start) * (it.speed || 1)); }); } }, "[ Entrada aqui"),
        el("button", { title: "Saída = playhead", onclick: () => { const h = clipAt(state.t); if (h?.clip !== it) return toast("Playhead fora deste clipe."); edit(() => { it.out = r3(it.in + (state.t - h.start) * (it.speed || 1)); }); } }, "Saída aqui ]")));
      box.append(selectField("Velocidade", it.speed || 1, [[0.5, "0,5×"], [0.75, "0,75×"], [1, "1× normal"], [1.25, "1,25×"], [1.5, "1,5×"], [2, "2×"], [3, "3×"]], v => edit(() => { const n = Number(v); if (n === 1) delete it.speed; else it.speed = n; })));
      if (m?.hasAudio) box.append(rangeField("Volume do som do clipe", it.volume ?? 1, (v, live) => { it.volume = v; if (live) applyFrame(state.t, state.playing); }, { max: 2 }));
    }
    box.append(el("div", { class: "field" }, el("label", {}, "Duração na timeline"), el("b", {}, clipLen(it).toFixed(3) + " s · " + Math.round(clipLen(it) * p.fps) + " quadros")));
    cameraInspector(box, it, clipStarts()[idx]);
    clipLookInspector(box, it);
    box.append(el("div", { class: "btnrow" },
      el("button", { onclick: split }, "✂ Dividir (S)"), el("button", { onclick: duplicateSelected }, "Duplicar"),
      el("button", { onclick: () => moveClip(idx, idx - 1) }, "← Mover"), el("button", { onclick: () => moveClip(idx, idx + 2) }, "Mover →"),
      el("button", { class: "danger", onclick: deleteSelected }, "Apagar")));
  } else if (it) {
    const m = media(it.mediaId);
    box.append(el("h3", {}, ROLE_NAME[it.role]), el("div", { class: "sub" }, m?.name || "?"));
    box.append(selectField("Faixa", it.role, [["music", "Música"], ["sfx", "Efeito sonoro"], ["voice", "Voz / narração"]], v => edit(() => { it.role = v; })));
    box.append(numField("Começa em (s)", it.start, v => edit(() => { it.start = r3(Math.max(0, v)); })));
    box.append(numField("Trecho: entrada (s)", it.in, v => edit(() => { it.in = r3(clamp(v, 0, it.out - 0.05)); }), { max: m?.duration }));
    box.append(numField("Trecho: saída (s)", it.out, v => edit(() => { it.out = r3(clamp(v, it.in + 0.05, m?.duration ?? v)); }), { max: m?.duration }));
    box.append(el("div", { class: "btnrow" }, el("button", { onclick: () => edit(() => { it.start = r3(state.t); }) }, "Começar no playhead")));
    if (it.role === "music") box.append(el("div", { class: "btnrow" }, el("button", { onclick: () => detectBeatsFor(m) }, "🥁 Detectar batidas"),
      state.beats?.length ? el("button", { onclick: cutClipsToBeats }, "✂ Cortar clipes na batida") : null));
    box.append(rangeField("Volume", it.volume, (v, live) => { it.volume = v; if (live) syncAudio(state.t, state.playing); }, { max: 2 }));
    box.append(numField("Fade in (s)", it.fadeIn || 0, v => edit(() => { it.fadeIn = r3(clamp(v, 0, 10)); }), { step: 0.1, max: 10 }));
    box.append(numField("Fade out (s)", it.fadeOut || 0, v => edit(() => { it.fadeOut = r3(clamp(v, 0, 10)); }), { step: 0.1, max: 10 }));
    box.append(el("div", { class: "btnrow" }, el("button", { onclick: split }, "✂ Dividir (S)"), el("button", { onclick: duplicateSelected }, "Duplicar"), el("button", { class: "danger", onclick: deleteSelected }, "Apagar")));
  } else {
    box.append(el("h3", {}, "Projeto"), el("div", { class: "sub" }, p.clips.length + " clipe(s) · " + p.tracks.length + " faixa(s) · " + tc(total())));
    box.append(el("div", { class: "field" }, el("label", {}, "Estilo rápido (textos, legendas e cor)"),
      el("div", { class: "presets" }, ...Object.entries(STYLE_PRESETS).map(([id, ps]) => el("button", { onclick: () => applyStylePreset(id) }, ps.label)))));
    box.append(selectField("Formato", p.aspectRatio, [["9:16", "9:16 · Reels/TikTok (1080×1920)"], ["4:5", "4:5 · Feed (1080×1350)"], ["1:1", "1:1 · Quadrado"], ["16:9", "16:9 · YouTube"]], v => edit(() => { p.aspectRatio = v; })));
    box.append(selectField("Quadros por segundo", p.fps, [[24, "24"], [25, "25"], [30, "30"], [60, "60"]], v => edit(() => { p.fps = Number(v); })));
    box.append(selectField("Enquadramento", p.fit, [["cover", "Preencher (corta bordas)"], ["contain", "Caber inteiro (faixas pretas)"]], v => edit(() => { p.fit = v; })));
    box.append(rangeField("Som original dos clipes", p.clipAudio.volume, (v, live) => { p.clipAudio.volume = v; if (live) applyFrame(state.t, state.playing); }, { max: 2 }));
    const mute = el("input", { type: "checkbox", ...(p.clipAudio.muted ? { checked: true } : {}) });
    mute.addEventListener("change", () => edit(() => { p.clipAudio.muted = mute.checked; }));
    box.append(el("div", { class: "field" }, el("label", { class: "row" }, mute, " Silenciar som original dos clipes")));
    box.append(el("div", { class: "hint" },
      el("div", {}, el("kbd", {}, "Espaço"), " play · ", el("kbd", {}, "S"), " dividir · ", el("kbd", {}, "Del"), " apagar"),
      el("div", {}, el("kbd", {}, "←"), el("kbd", {}, "→"), " 1 quadro · ", el("kbd", {}, "Shift"), "+setas 1 s"),
      el("div", {}, el("kbd", {}, "Ctrl+Z"), " desfazer · ", el("kbd", {}, "Ctrl+D"), " duplicar"),
      el("div", {}, "Arraste o clipe para reordenar; puxe as bordas para cortar.")));
  }
}

/* ---------------- renders ---------------- */
let renderPoll = 0;
async function startRender() {
  if (!P()?.clips.length) return toast("Adicione clipes na timeline primeiro.", true);
  await flushSave();
  if (state.savedDirty !== state.dirty) return toast("Não consegui salvar antes do render.", true);
  try {
    $("#renderButton").disabled = true;
    await api("/projects/" + P().id + "/render", { method: "POST" });
    toast("Render enviado ao servidor.");
    openRenders();
  } catch (e) { toast(e.message, true); }
  finally { $("#renderButton").disabled = false; }
}
async function openRenders() { $("#rendersModal").hidden = false; await loadRenders(); }
async function loadRenders() {
  clearTimeout(renderPoll);
  if ($("#rendersModal").hidden || !P()) return;
  const { renders } = await api("/projects/" + P().id + "/renders");
  const box = $("#rendersList"); const keep = new Map([...box.querySelectorAll("video")].map(v => [v.dataset.id, v]));
  box.textContent = "";
  if (!renders.length) box.append(el("p", { class: "muted" }, "Nenhum render ainda."));
  for (const r of renders) {
    const card = el("div", { class: "rnd" },
      el("div", { class: "top2" }, el("span", { class: "st " + r.status }, { queued: "na fila", processing: "renderizando", completed: "pronto", failed: "falhou", canceled: "cancelado" }[r.status] || r.status),
        el("b", {}, r.title), el("span", { class: "muted" }, new Date(r.createdAt).toLocaleString("pt-BR")), el("span", { class: "spacer" }),
        ["queued", "processing"].includes(r.status) ? el("button", { onclick: async () => { await api("/renders/" + r.id + "/cancel", { method: "POST" }); loadRenders(); } }, "Cancelar") : null,
        r.status === "completed" ? el("a", { class: "link primary", href: r.downloadUrl }, "⬇ Baixar MP4") : null));
    if (["queued", "processing"].includes(r.status)) card.append(el("div", { class: "muted" }, (r.stage || "") + " · " + (r.progress || 0) + "%"), el("div", { class: "bar" }, el("i", { style: "width:" + (r.progress || 0) + "%" })));
    if (r.status === "failed") card.append(el("div", { class: "muted" }, r.error || "Falhou."));
    if (r.status === "completed") {
      const v = keep.get(r.id) || el("video", { controls: true, preload: "metadata", src: r.fileUrl, "data-id": r.id });
      card.append(v, el("div", { class: "muted" }, (r.output?.duration ?? 0).toFixed(2) + " s · " + ((r.output?.size ?? 0) / 1048576).toFixed(1) + " MB · " + r.output?.width + "×" + r.output?.height));
    }
    box.append(card);
  }
  if (renders.some(r => ["queued", "processing"].includes(r.status))) renderPoll = setTimeout(loadRenders, 1500);
}

/* ---------------- render all ---------------- */
function renderAll() {
  const p = P(); if (!p) return;
  const frame = $("#frame");
  frame.style.aspectRatio = p.width + "/" + p.height;
  frame.classList.toggle("contain", p.fit === "contain");
  renderTimeline(); renderInspector(); renderPlayhead(); renderLayers(state.t);
  $("#undoButton").disabled = !state.undo.length; $("#redoButton").disabled = !state.redo.length;
}

/* ---------------- wiring ---------------- */
function bind() {
  $("#playButton").onclick = () => (state.playing ? pause() : play());
  $("#toStart").onclick = () => seek(0);
  $("#toEnd").onclick = () => seek(total());
  $("#stepBack").onclick = () => { pause(); seek(state.t - frameDur()); };
  $("#stepFwd").onclick = () => { pause(); seek(state.t + frameDur()); };
  $("#splitButton").onclick = split;
  $("#addTextButton").onclick = addTextOverlay;
  $("#captionButton").onclick = autoCaptions;
  $("#undoButton").onclick = () => { if (state.undo.length) { state.redo.push(snapshot()); restore(state.undo.pop()); } };
  $("#redoButton").onclick = () => { if (state.redo.length) { state.undo.push(snapshot()); restore(state.redo.pop()); } };
  $("#renderButton").onclick = startRender;
  $("#rendersButton").onclick = openRenders;
  $("#closeRenders").onclick = () => { $("#rendersModal").hidden = true; clearTimeout(renderPoll); };
  $("#newProject").onclick = newProject;
  $("#deleteProject").onclick = async () => {
    if (!P()) return;
    if (!confirm("Apagar o projeto \"" + P().title + "\" e as mídias enviadas para ele? Não dá para desfazer.")) return;
    try {
      const id = P().id; clearTimeout(saveTimer); state.dirty = state.savedDirty;
      await api("/projects/" + id, { method: "DELETE" });
      state.project = null; history.replaceState(null, "", "/cortes");
      await refreshProjectList(true);
      toast("Projeto apagado.");
    } catch (e) { toast(e.message, true); }
  };
  $("#projectSelect").onchange = e => openProject(e.target.value);
  $("#titleInput").addEventListener("change", e => { if (P()) commit(() => { P().title = e.target.value.trim() || "Sem título"; }); });
  $("#fileInput").addEventListener("change", e => { uploadMany([...e.target.files]); e.target.value = ""; });
  const dz = $("#dropZone");
  ["dragenter", "dragover"].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove("over"); }));
  dz.addEventListener("drop", e => uploadMany([...e.dataTransfer.files]));
  document.querySelectorAll(".filter button").forEach(b => b.onclick = () => {
    document.querySelectorAll(".filter button").forEach(x => x.classList.remove("on")); b.classList.add("on");
    state.filter = b.dataset.kind; renderMedia();
  });
  // drop media from bin onto lanes
  document.querySelectorAll(".lane").forEach(lane => {
    lane.addEventListener("dragover", e => { if (e.dataTransfer.types.includes("text/mediaforge-media")) e.preventDefault(); });
    lane.addEventListener("drop", e => {
      const id = e.dataTransfer.getData("text/mediaforge-media"); const m = media(id); if (!m) return;
      e.preventDefault();
      const sec = (e.clientX - lane.getBoundingClientRect().left) / state.zoom;
      if (lane.dataset.lane === "overlay") {
        if (m.kind !== "image") return toast("Na faixa de camadas vão imagens; use T+ Texto para texto.", true);
        const before = state.t; state.t = Math.max(0, snap(sec)); addImageOverlay(m); state.t = before; return;
      }
      if (lane.dataset.lane === "video") {
        if (m.kind === "audio") return toast("Áudio vai nas faixas de música/SFX/voz.", true);
        const starts = clipStarts(); let idx = P().clips.length;
        for (let i = 0; i < starts.length; i++) if (sec < starts[i] + clipLen(P().clips[i]) / 2) { idx = i; break; }
        addClip(m, idx);
      } else {
        if (!m.hasAudio) return toast("Essa mídia não tem som.", true);
        addTrack(m, lane.dataset.lane, Math.max(0, snap(sec)));
      }
    });
  });
  // seek by clicking ruler / empty lane space
  const seekFromEvent = e => { const rect = $("#tlContent").getBoundingClientRect(); seek((e.clientX - rect.left) / state.zoom); };
  $("#ruler").addEventListener("pointerdown", e => {
    seekFromEvent(e);
    const mv = ev => seekFromEvent(ev), up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  });
  document.querySelectorAll(".lane").forEach(l => l.addEventListener("pointerdown", e => {
    if (e.target === l) { state.selected = null; seekFromEvent(e); renderAll(); }
  }));
  const setZoom = z => { const sc = $("#tlScroll"); const center = (sc.scrollLeft + sc.clientWidth / 2) / state.zoom;
    state.zoom = clamp(z, 10, 600); $("#zoomRange").value = Math.round(state.zoom); renderTimeline(); renderPlayhead();
    sc.scrollLeft = center * state.zoom - sc.clientWidth / 2; };
  $("#zoomRange").addEventListener("input", e => setZoom(Number(e.target.value)));
  $("#zoomIn").onclick = () => setZoom(state.zoom * 1.4);
  $("#zoomOut").onclick = () => setZoom(state.zoom / 1.4);
  $("#zoomFit").onclick = () => { fitZoom(); renderTimeline(); renderPlayhead(); };
  $("#tlScroll").addEventListener("wheel", e => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); setZoom(state.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); } }, { passive: false });
  window.addEventListener("keydown", e => {
    if (e.target.closest("input,select,textarea")) return;
    const k = e.key.toLowerCase();
    if (k === " ") { e.preventDefault(); state.playing ? pause() : play(); }
    else if (k === "s" && !e.ctrlKey && !e.metaKey) { e.preventDefault(); split(); }
    else if (k === "t" && !e.ctrlKey && !e.metaKey) { e.preventDefault(); addTextOverlay(); }
    else if (k === "delete" || k === "backspace") { e.preventDefault(); deleteSelected(); }
    else if (k === "arrowleft") { e.preventDefault(); pause(); seek(state.t - (e.shiftKey ? 1 : frameDur())); }
    else if (k === "arrowright") { e.preventDefault(); pause(); seek(state.t + (e.shiftKey ? 1 : frameDur())); }
    else if (k === "home") seek(0);
    else if (k === "end") seek(total());
    else if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); (e.shiftKey ? $("#redoButton") : $("#undoButton")).click(); }
    else if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); $("#redoButton").click(); }
    else if ((e.ctrlKey || e.metaKey) && k === "d") { e.preventDefault(); duplicateSelected(); }
    else if ((e.ctrlKey || e.metaKey) && k === "s") { e.preventDefault(); flushSave(); }
    else if (k === "+" || k === "=") $("#zoomIn").click();
    else if (k === "-") $("#zoomOut").click();
    else if (k === "escape") { state.selected = null; renderAll(); }
  });
  window.addEventListener("resize", () => renderTimeline());
  window.addEventListener("beforeunload", e => { if (state.savedDirty !== state.dirty) { save(); e.preventDefault(); } });
}

async function boot() {
  bind();
  try {
    const st = await api("/status");
    state.fonts = st.fonts || [];
    await Promise.all(state.fonts.map(f => { try { const ff = new FontFace(f.family, "url(" + f.url + ")", { weight: String(f.weight) }); document.fonts.add(ff); return ff.load().catch(() => {}); } catch { return null; } }));
    const pill = $("#serverState");
    pill.textContent = st.renderer.online ? "● render online" : "render indisponível";
    pill.className = "pill " + (st.renderer.online ? "ok" : "bad"); pill.title = st.renderer.message;
    await refreshMedia();
    await refreshProjectList(true);
  } catch (e) { toast(e.message, true); }
}
boot();
