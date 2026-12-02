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
  zoom: 90, undo: [], redo: [], dirty: 0, saving: false, savedDirty: 0
};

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

function snapshot() { return JSON.stringify({ clips: P().clips, tracks: P().tracks, clipAudio: P().clipAudio, fit: P().fit, aspectRatio: P().aspectRatio, fps: P().fps, title: P().title }); }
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
      project: { title: p.title, aspectRatio: p.aspectRatio, fps: p.fps, fit: p.fit, clipAudio: p.clipAudio, clips: p.clips, tracks: p.tracks } } });
    p.revision = out.project.revision; p.duration = out.project.duration;
    if (state.dirty === sent) { // nothing changed meanwhile: adopt normalized server values
      p.clips = out.project.clips; p.tracks = out.project.tracks; p.clipAudio = out.project.clipAudio; renderAll();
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
  state.project = project; state.undo = []; state.redo = []; state.selected = null; state.dirty = state.savedDirty = 0;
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
  const { media: list } = await api("/media");
  state.media = new Map(list.map(m => [m.id, m]));
  renderMedia(); renderAll();
}

/* ---------------- uploads ---------------- */
async function uploadFile(file) {
  const row = el("div", { class: "up" }, el("div", {}, file.name), el("div", { class: "bar" }, el("i")));
  $("#uploads").append(row);
  const bar = row.querySelector("i");
  try {
    const start = await api("/uploads", { method: "POST", body: { filename: file.name, size: file.size } });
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
  const items = [...state.media.values()].filter(m => !state.filter || m.kind === state.filter);
  $("#mediaCount").textContent = state.media.size;
  if (!items.length) { list.append(el("p", { class: "muted" }, "Nenhuma mídia ainda.")); return; }
  for (const m of items) {
    const thumb = el("div", { class: "thumb" + (m.kind === "audio" ? " audio" : ""), style: m.thumbUrl ? "background-image:url('" + m.thumbUrl + "')" : "" },
      m.duration ? el("span", { class: "dur" }, tc(m.duration)) : null);
    const btns = el("div", { class: "btns" });
    if (m.kind !== "audio") btns.append(el("button", { onclick: () => addClip(m) }, "+ Timeline"));
    else {
      btns.append(el("button", { onclick: () => addTrack(m, "music") }, "+ Música"));
      btns.append(el("button", { onclick: () => addTrack(m, "sfx") }, "+ SFX"));
      btns.append(el("button", { onclick: () => addTrack(m, "voice") }, "+ Voz"));
    }
    if (m.kind === "video" && m.hasAudio) btns.append(el("button", { title: "Usar só o som deste vídeo", onclick: () => addTrack(m, "sfx") }, "+ Som"));
    btns.append(el("button", { class: "del", title: "Apagar mídia", onclick: () => removeMedia(m) }, "✕"));
    const item = el("div", { class: "item", draggable: "true" }, thumb,
      el("div", { class: "meta" }, el("span", { class: "name", title: m.name }, m.name),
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
  return s.type === "clip" ? P().clips.find(c => c.id === s.id) : P().tracks.find(t => t.id === s.id);
}
function deleteSelected() {
  const s = state.selected; if (!s) return;
  commit(() => {
    if (s.type === "clip") P().clips = P().clips.filter(c => c.id !== s.id);
    else P().tracks = P().tracks.filter(t => t.id !== s.id);
    state.selected = null;
  });
}
function duplicateSelected() {
  const it = selectedItem(); if (!it) return;
  commit(() => {
    const copy = { ...it, id: uid() };
    if (state.selected.type === "clip") { const i = P().clips.indexOf(it); P().clips.splice(i + 1, 0, copy); }
    else { copy.start = r3(it.start + (it.out - it.in)); P().tracks.push(copy); }
    state.selected = { type: state.selected.type, id: copy.id };
  });
}
function split() {
  if (!P()) return;
  const f = frameDur();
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
  if (!hit) { showLayer(null); vids.forEach(v => v.pause()); return; }
  const m = media(hit.clip.mediaId); if (!m) return;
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
  const tracksEnd = p.tracks.reduce((s, t) => Math.max(s, t.start + t.out - t.in), 0);
  const width = Math.max($("#tlScroll").clientWidth, X(Math.max(total(), tracksEnd) + 5));
  $("#tlContent").style.width = width + "px";
  renderRuler(width);
  const lv = $("#laneVideo"); lv.textContent = "";
  const starts = clipStarts();
  p.clips.forEach((c, i) => {
    const m = media(c.mediaId);
    lv.append(block("clip", X(starts[i]), X(clipLen(c)), (m?.name || "mídia ausente") + " · " + clipLen(c).toFixed(2) + "s", c, "clip"));
  });
  for (const lane of Object.values(ROLE_LANE)) $(lane).textContent = "";
  for (const t of p.tracks) {
    const m = media(t.mediaId);
    $(ROLE_LANE[t.role]).append(block(t.role, X(t.start), X(t.out - t.in), (m?.name || "áudio ausente"), t, "track"));
  }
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
function renderInspector() {
  const box = $("#inspector"); box.textContent = ""; const p = P(); if (!p) return;
  const it = selectedItem();
  const edit = fn => commit(fn);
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
    box.append(rangeField("Volume", it.volume, (v, live) => { it.volume = v; if (live) syncAudio(state.t, state.playing); }, { max: 2 }));
    box.append(numField("Fade in (s)", it.fadeIn || 0, v => edit(() => { it.fadeIn = r3(clamp(v, 0, 10)); }), { step: 0.1, max: 10 }));
    box.append(numField("Fade out (s)", it.fadeOut || 0, v => edit(() => { it.fadeOut = r3(clamp(v, 0, 10)); }), { step: 0.1, max: 10 }));
    box.append(el("div", { class: "btnrow" }, el("button", { onclick: split }, "✂ Dividir (S)"), el("button", { onclick: duplicateSelected }, "Duplicar"), el("button", { class: "danger", onclick: deleteSelected }, "Apagar")));
  } else {
    box.append(el("h3", {}, "Projeto"), el("div", { class: "sub" }, p.clips.length + " clipe(s) · " + p.tracks.length + " faixa(s) · " + tc(total())));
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
  renderTimeline(); renderInspector(); renderPlayhead();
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
  $("#undoButton").onclick = () => { if (state.undo.length) { state.redo.push(snapshot()); restore(state.undo.pop()); } };
  $("#redoButton").onclick = () => { if (state.redo.length) { state.undo.push(snapshot()); restore(state.redo.pop()); } };
  $("#renderButton").onclick = startRender;
  $("#rendersButton").onclick = openRenders;
  $("#closeRenders").onclick = () => { $("#rendersModal").hidden = true; clearTimeout(renderPoll); };
  $("#newProject").onclick = newProject;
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
    const pill = $("#serverState");
    pill.textContent = st.renderer.online ? "● render online" : "render indisponível";
    pill.className = "pill " + (st.renderer.online ? "ok" : "bad"); pill.title = st.renderer.message;
    await refreshMedia();
    await refreshProjectList(true);
  } catch (e) { toast(e.message, true); }
}
boot();
