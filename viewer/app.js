/* TimeLens viewer: timelapse playback of stored webcam frames.
 *
 * Data (all relative to MEDIA):
 *   index.json                       {cameras: [{id, label}], days: {cam: [UTC days]}}
 *   manifests/<cam>/<UTC day>.json   {frames: [{t, key, w, h, ...}]}
 *   status/<cam>.json                {offline_since, last_success, ...}
 *   frames/...                       JPEG files
 * Days in the UI are local days in Europe/Sofia; a local day spans two UTC days.
 */
'use strict';

const MEDIA = 'media/';
const TZ = 'Europe/Sofia';
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const LIVE_REFRESH_MS = 60e3;
const PRELOAD_AHEAD = 24;
const PRELOAD_CONCURRENCY = 6;
const CACHE_LIMIT = 160;
const GRID_STALE_MS = 15 * 60e3;
const MAX_ZOOM = 24;

const $ = (id) => document.getElementById(id);
const el = {
  camera: $('camera'), day: $('day'), status: $('status'),
  modeSingle: $('modeSingle'), modeGrid: $('modeGrid'),
  single: $('single'), grid: $('grid'), viewport: $('viewport'),
  empty: $('empty'), zoomHud: $('zoomHud'),
  prev: $('prev'), next: $('next'), play: $('play'), reverse: $('reverse'),
  speed: $('speed'), live: $('live'), time: $('time'), counter: $('counter'),
  timeline: $('timeline'), timelineCanvas: $('timelineCanvas'),
};

// The frame is drawn on a canvas (decoded images, no flicker, easy zoom math).
const canvas = document.createElement('canvas');
canvas.className = 'frame-canvas';
canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
$('frame').replaceWith(canvas);
const ctx = canvas.getContext('2d');

// ---------------------------------------------------------------- time utils

const fmtDate = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const fmtTime = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtHM = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
const fmtDayLabel = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

const localDay = (ms) => fmtDate.format(ms);          // YYYY-MM-DD in Sofia
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => utcDay(Date.parse(day + 'T12:00:00Z') + n * DAY);

function tzOffset(ms) {  // Sofia offset from UTC in ms at instant ms
  const p = Object.fromEntries(fmtParts.formatToParts(ms).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
function localMidnight(day) {  // epoch ms of 00:00 Sofia time on local day
  const guess = Date.parse(day + 'T00:00:00Z');
  return guess - tzOffset(guess - 3 * HOUR);
}

// ---------------------------------------------------------------- data

const state = {
  index: { cameras: [], days: {} },
  mode: 'single',
  cam: null,
  day: null,
  frames: new Map(),     // cam -> [{t, key, w, h}] for the selected local day
  times: [],             // playback timeline (ms)
  idx: 0,
  dir: 0,                // 0 paused, 1 forward, -1 backward
  fps: 10,
  live: false,
  status: new Map(),
};

async function getJSON(path) {
  const res = await fetch(MEDIA + path, { cache: 'no-cache' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const cameraLabel = (id) => (state.index.cameras.find((c) => c.id === id) || { label: id }).label;

function availableDays() {
  const set = new Set();
  const today = localDay(Date.now());
  for (const days of Object.values(state.index.days || {})) {
    for (const d of days) {
      set.add(d);
      const next = addDays(d, 1);   // UTC evening belongs to the next local day
      if (next <= today) set.add(next);
    }
  }
  return [...set].sort().reverse();
}

async function loadDayFrames(cam, day) {
  // Local day D = parts of UTC days D-1 and D.
  const lists = await Promise.all([addDays(day, -1), day].map((d) =>
    getJSON(`manifests/${cam}/${d}.json`).catch((e) => { console.warn(e); return null; })));
  const frames = [];
  for (const m of lists) {
    for (const f of (m && m.frames) || []) {
      const t = Date.parse(f.t);
      if (localDay(t) === day) frames.push({ t, key: f.key, w: f.w, h: f.h });
    }
  }
  frames.sort((a, b) => a.t - b.t);
  return frames;
}

async function loadStatus(cams) {
  await Promise.all(cams.map(async (c) => {
    try { state.status.set(c, await getJSON(`status/${c}.json`)); } catch { /* ignore */ }
  }));
}

function camsInView() {
  return state.mode === 'grid' ? state.index.cameras.map((c) => c.id) : [state.cam];
}

async function loadView({ keepTime = true } = {}) {
  const cams = camsInView();
  const prevT = state.times[state.idx];
  const lists = await Promise.all(cams.map((c) => loadDayFrames(c, state.day)));
  state.frames = new Map(cams.map((c, i) => [c, lists[i]]));
  const all = new Set();
  for (const list of lists) for (const f of list) all.add(f.t);
  state.times = [...all].sort((a, b) => a - b);
  await loadStatus(cams);

  if (state.live || !state.times.length) {
    state.idx = Math.max(0, state.times.length - 1);
  } else if (keepTime && prevT != null) {
    state.idx = nearestIndex(state.times, prevT);
  } else if (state.pendingT != null) {
    state.idx = nearestIndex(state.times, state.pendingT);
  } else {
    state.idx = state.times.length - 1;
  }
  state.pendingT = null;
  buildGrid();
  renderStatus();
  await show(state.idx);
  drawTimeline();
}

function nearestIndex(arr, t) {
  if (!arr.length) return 0;
  let lo = 0, hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < t) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(arr[lo - 1] - t) <= Math.abs(arr[lo] - t)) lo--;
  return lo;
}

function frameAt(cam, t) {  // last frame at or before t, else first after
  const list = state.frames.get(cam) || [];
  if (!list.length) return null;
  let lo = 0, hi = list.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].t <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return list[best >= 0 ? best : 0];
}

// ---------------------------------------------------------------- image cache

const cache = new Map();   // key -> {img, ready: Promise}
let inflight = 0;
const queue = [];

function loadImage(key) {
  let entry = cache.get(key);
  if (entry) { cache.delete(key); cache.set(key, entry); return entry.ready; }  // LRU touch
  const img = new Image();
  img.decoding = 'async';
  entry = { img, ready: null };
  entry.ready = new Promise((resolve) => {
    const start = () => {
      inflight++;
      img.onload = () => {
        (img.decode ? img.decode() : Promise.resolve()).catch(() => {}).finally(() => { inflight--; pump(); resolve(img); });
      };
      img.onerror = () => { inflight--; pump(); cache.delete(key); resolve(null); };
      img.src = MEDIA + key;
    };
    queue.push(start);
    pump();
  });
  cache.set(key, entry);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return entry.ready;
}
function pump() {
  while (inflight < PRELOAD_CONCURRENCY && queue.length) queue.shift()();
}

function preload(fromIdx, dir) {
  const step = dir < 0 ? -1 : 1;
  for (let i = 1; i <= PRELOAD_AHEAD; i++) {
    const j = fromIdx + i * step;
    if (j < 0 || j >= state.times.length) break;
    for (const cam of camsInView()) {
      const f = frameAt(cam, state.times[j]);
      if (f && !cache.has(f.key)) loadImage(f.key);
    }
  }
}

// ---------------------------------------------------------------- single view: zoom & pan

const view = { img: null, scale: 1, fit: 1, tx: 0, ty: 0, size: '' };

function resizeCanvas() {
  const r = el.viewport.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(r.width * dpr));
  canvas.height = Math.max(1, Math.round(r.height * dpr));
  if (view.img) { const z = view.scale / view.fit; fitImage(view.img, z); }
  draw();
}

function fitImage(img, zoom = 1) {
  const r = el.viewport.getBoundingClientRect();
  view.fit = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
  const cx = r.width / 2, cy = r.height / 2;
  // keep the image point at the viewport centre when refitting
  const ix = view.img && view.scale ? (cx - view.tx) / view.scale : img.naturalWidth / 2;
  const iy = view.img && view.scale ? (cy - view.ty) / view.scale : img.naturalHeight / 2;
  view.scale = view.fit * zoom;
  view.tx = cx - ix * view.scale;
  view.ty = cy - iy * view.scale;
  clampView();
}

function resetZoom() {
  if (!view.img) return;
  const r = el.viewport.getBoundingClientRect();
  view.scale = view.fit;
  view.tx = (r.width - view.img.naturalWidth * view.scale) / 2;
  view.ty = (r.height - view.img.naturalHeight * view.scale) / 2;
  draw();
}

function clampView() {
  if (!view.img) return;
  const r = el.viewport.getBoundingClientRect();
  const w = view.img.naturalWidth * view.scale, h = view.img.naturalHeight * view.scale;
  view.tx = w <= r.width ? (r.width - w) / 2 : Math.min(0, Math.max(r.width - w, view.tx));
  view.ty = h <= r.height ? (r.height - h) / 2 : Math.min(0, Math.max(r.height - h, view.ty));
}

function zoomAt(px, py, factor) {
  if (!view.img) return;
  const next = Math.min(view.fit * MAX_ZOOM, Math.max(view.fit, view.scale * factor));
  const k = next / view.scale;
  view.tx = px - (px - view.tx) * k;
  view.ty = py - (py - view.ty) * k;
  view.scale = next;
  clampView();
  draw();
}

function draw() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (view.img) {
    const zoom = view.scale / view.fit;
    ctx.imageSmoothingEnabled = view.scale < 2;
    ctx.imageSmoothingQuality = 'high';
    ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.tx, dpr * view.ty);
    ctx.drawImage(view.img, 0, 0);
    el.zoomHud.hidden = zoom < 1.01;
    el.zoomHud.textContent = `${zoom.toFixed(1)}x  (double-click to reset)`;
  } else {
    el.zoomHud.hidden = true;
  }
}

function localPoint(e) {
  const r = el.viewport.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

el.viewport.addEventListener('wheel', (e) => {
  e.preventDefault();
  const p = localPoint(e);
  const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  zoomAt(p.x, p.y, Math.exp(-delta * 0.0015));
}, { passive: false });

const pointers = new Map();
let pinch = null;
el.viewport.addEventListener('pointerdown', (e) => {
  el.viewport.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, localPoint(e));
  el.viewport.classList.add('dragging');
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }
});
el.viewport.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  const prev = pointers.get(e.pointerId);
  const cur = localPoint(e);
  pointers.set(e.pointerId, cur);
  if (pointers.size === 1) {
    view.tx += cur.x - prev.x;
    view.ty += cur.y - prev.y;
    clampView();
    draw();
  } else if (pointers.size === 2 && pinch) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    view.tx += mid.x - pinch.mid.x;
    view.ty += mid.y - pinch.mid.y;
    zoomAt(mid.x, mid.y, dist / (pinch.dist || dist));
    pinch = { dist, mid };
  }
});
const endPointer = (e) => {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
  if (!pointers.size) el.viewport.classList.remove('dragging');
};
el.viewport.addEventListener('pointerup', endPointer);
el.viewport.addEventListener('pointercancel', endPointer);
el.viewport.addEventListener('dblclick', resetZoom);
new ResizeObserver(resizeCanvas).observe(el.viewport);

// ---------------------------------------------------------------- grid view

function buildGrid() {
  el.grid.replaceChildren();
  if (state.mode !== 'grid') return;
  for (const c of state.index.cameras) {
    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.dataset.cam = c.id;
    tile.innerHTML = '<img alt=""><span class="label"></span><span class="age"></span>';
    tile.querySelector('.label').textContent = c.label;
    tile.querySelector('img').alt = c.label;
    tile.title = 'Open this camera';
    tile.addEventListener('click', () => { state.cam = c.id; el.camera.value = c.id; setMode('single'); });
    el.grid.append(tile);
  }
}

// ---------------------------------------------------------------- render

let showToken = 0;
async function show(idx) {
  const token = ++showToken;
  const n = state.times.length;
  el.empty.hidden = n > 0;
  if (!n) {
    view.img = null; draw();
    el.time.textContent = '--:--';
    el.counter.textContent = '';
    for (const img of el.grid.querySelectorAll('img')) img.removeAttribute('src');
    drawTimeline();
    return;
  }
  idx = Math.max(0, Math.min(n - 1, idx));
  const t = state.times[idx];

  if (state.mode === 'single') {
    const f = frameAt(state.cam, t);
    const img = f && await loadImage(f.key);
    if (token !== showToken) return;
    if (img) {
      const size = `${img.naturalWidth}x${img.naturalHeight}`;
      if (!view.img || view.size !== size) {
        view.img = img; view.size = size; view.scale = 0;
        fitImage(img, 1);
        resetZoom();
      }
      view.img = img;
      draw();
    }
  } else {
    const tiles = [...el.grid.children];
    const imgs = await Promise.all(tiles.map((tile) => {
      const f = frameAt(tile.dataset.cam, t);
      return f ? loadImage(f.key).then((img) => ({ f, img })) : null;
    }));
    if (token !== showToken) return;
    tiles.forEach((tile, i) => {
      const r = imgs[i];
      const img = tile.querySelector('img');
      const age = tile.querySelector('.age');
      if (r && r.img) {
        if (img.getAttribute('src') !== r.img.src) img.src = r.img.src;
        age.textContent = Math.abs(r.f.t - t) > GRID_STALE_MS ? fmtHM.format(r.f.t) : '';
      } else {
        img.removeAttribute('src');
        age.textContent = 'no frame';
      }
    });
  }

  state.idx = idx;
  el.time.textContent = fmtTime.format(t);
  el.counter.textContent = `${idx + 1} / ${n}`;
  drawTimeline();
  updateHash();
  preload(idx, state.dir || 1);
}

function renderStatus() {
  const msgs = [];
  for (const cam of camsInView()) {
    const s = state.status.get(cam);
    if (s && s.offline_since) {
      const since = Date.parse(s.offline_since);
      msgs.push(`${state.mode === 'grid' ? cameraLabel(cam) + ': ' : ''}offline since ${fmtDayLabel.format(since)} ${fmtHM.format(since)}`);
    }
  }
  el.status.hidden = !msgs.length;
  el.status.textContent = msgs.join(' | ');
}

// ---------------------------------------------------------------- timeline

function timelineRange() {
  const day0 = localMidnight(state.day);
  const day1 = localMidnight(addDays(state.day, 1));
  if (!state.times.length) return [day0, day1];
  let a = Math.floor(state.times[0] / HOUR) * HOUR;
  let b = Math.ceil((state.times[state.times.length - 1] + 1) / HOUR) * HOUR;
  if (b - a < HOUR) b = a + HOUR;
  return [Math.max(day0, a), Math.min(day1, b)];
}

function drawTimeline() {
  const c = el.timelineCanvas;
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
  }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const [r0, r1] = timelineRange();
  const x = (t) => ((t - r0) / (r1 - r0)) * (w - 2) + 1;

  g.fillStyle = '#0e1116';
  g.fillRect(0, 0, w, h);

  // ticks
  const minutes = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360];
  const spanMin = (r1 - r0) / 60e3;
  const step = (minutes.find((m) => (w / (spanMin / m)) >= 70) || 360) * 60e3;
  g.font = '11px system-ui, sans-serif';
  g.textBaseline = 'top';
  for (let t = Math.ceil(r0 / step) * step; t <= r1; t += step) {
    const xx = Math.round(x(t)) + 0.5;
    g.strokeStyle = '#2b3340';
    g.beginPath(); g.moveTo(xx, 0); g.lineTo(xx, h); g.stroke();
    g.fillStyle = '#8b96a5';
    g.fillText(fmtHM.format(t), xx + 3, 2);
  }

  // frame marks
  g.fillStyle = '#4ea1ff66';
  for (const t of state.times) g.fillRect(Math.round(x(t)), h - 16, 1, 12);

  // playhead
  if (state.times.length) {
    const px = Math.round(x(state.times[state.idx])) + 0.5;
    g.strokeStyle = '#4ea1ff';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, h); g.stroke();
    g.lineWidth = 1;
  }
}

function seekFromEvent(e) {
  if (!state.times.length) return;
  const r = el.timeline.getBoundingClientRect();
  const [r0, r1] = timelineRange();
  const t = r0 + ((e.clientX - r.left) / r.width) * (r1 - r0);
  setLive(false);
  show(nearestIndex(state.times, t));
}
let scrubbing = false;
el.timeline.addEventListener('pointerdown', (e) => { scrubbing = true; el.timeline.setPointerCapture(e.pointerId); pause(); seekFromEvent(e); });
el.timeline.addEventListener('pointermove', (e) => { if (scrubbing) seekFromEvent(e); });
el.timeline.addEventListener('pointerup', () => { scrubbing = false; });
el.timeline.addEventListener('pointercancel', () => { scrubbing = false; });
new ResizeObserver(drawTimeline).observe(el.timeline);

// ---------------------------------------------------------------- playback

let timer = null;
function play(dir) {
  setLive(false);
  if (state.dir === dir) { pause(); return; }
  const n = state.times.length;
  if (dir > 0 && state.idx >= n - 1) state.idx = 0;
  if (dir < 0 && state.idx <= 0) state.idx = n - 1;
  state.dir = dir;
  updateButtons();
  tick();
}
function pause() {
  state.dir = 0;
  clearTimeout(timer);
  updateButtons();
}
async function tick() {
  if (!state.dir) return;
  const started = performance.now();
  const next = state.idx + state.dir;
  if (next < 0 || next >= state.times.length) { pause(); return; }
  await show(next);
  if (!state.dir) return;
  const wait = Math.max(0, 1000 / state.fps - (performance.now() - started));
  timer = setTimeout(tick, wait);
}
function step(d) { pause(); setLive(false); show(state.idx + d); }

function updateButtons() {
  el.play.innerHTML = state.dir > 0 ? '&#10074;&#10074;' : '&#9654;';
  el.reverse.setAttribute('aria-pressed', String(state.dir < 0));
  el.live.setAttribute('aria-pressed', String(state.live));
}

let liveTimer = null;
function setLive(on) {
  if (state.live === on) return;
  state.live = on;
  clearInterval(liveTimer);
  if (on) {
    pause();
    const today = localDay(Date.now());
    if (state.day !== today && availableDays().includes(today)) {
      state.day = today; el.day.value = today;
      loadView();
    } else {
      show(state.times.length - 1);
    }
    liveTimer = setInterval(refreshLive, LIVE_REFRESH_MS);
  }
  updateButtons();
}
async function refreshLive() {
  try {
    state.index = (await getJSON('index.json')) || state.index;
    fillDays();
    await loadView();
  } catch (e) { console.warn(e); }
}

// ---------------------------------------------------------------- controls & state

function fillCameras() {
  el.camera.replaceChildren(...state.index.cameras.map((c) => new Option(c.label, c.id)));
  if (!state.index.cameras.some((c) => c.id === state.cam)) state.cam = state.index.cameras[0]?.id || null;
  el.camera.value = state.cam;
}
function fillDays() {
  const days = availableDays();
  const cur = state.day;
  el.day.replaceChildren(...days.map((d) => new Option(fmtDayLabel.format(localMidnight(d) + 12 * HOUR), d)));
  state.day = days.includes(cur) ? cur : (days[0] || localDay(Date.now()));
  el.day.value = state.day;
}

function setMode(mode) {
  state.mode = mode;
  el.modeSingle.setAttribute('aria-pressed', String(mode === 'single'));
  el.modeGrid.setAttribute('aria-pressed', String(mode === 'grid'));
  el.single.hidden = mode !== 'single';
  el.grid.hidden = mode !== 'grid';
  el.camera.disabled = mode === 'grid';
  view.img = null; view.size = '';
  loadView().then(resizeCanvas);
}

let hashTimer = null;
function updateHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    const p = new URLSearchParams();
    p.set('mode', state.mode);
    if (state.cam) p.set('cam', state.cam);
    p.set('day', state.day);
    if (state.times.length && !state.live) p.set('t', new Date(state.times[state.idx]).toISOString());
    if (state.live) p.set('live', '1');
    history.replaceState(null, '', '#' + p.toString());
  }, 300);
}
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (p.get('mode') === 'grid') state.mode = 'grid';
  if (p.get('cam')) state.cam = p.get('cam');
  if (p.get('day')) state.day = p.get('day');
  if (p.get('t')) state.pendingT = Date.parse(p.get('t'));
  return p.get('live') === '1' || !p.get('t');
}

el.camera.addEventListener('change', () => { state.cam = el.camera.value; view.img = null; view.size = ''; loadView(); });
el.day.addEventListener('change', () => { setLive(false); state.day = el.day.value; state.times = []; loadView({ keepTime: false }); });
el.modeSingle.addEventListener('click', () => setMode('single'));
el.modeGrid.addEventListener('click', () => setMode('grid'));
el.play.addEventListener('click', () => play(1));
el.reverse.addEventListener('click', () => play(-1));
el.prev.addEventListener('click', () => step(-1));
el.next.addEventListener('click', () => step(1));
el.speed.addEventListener('change', () => { state.fps = +el.speed.value; });
el.live.addEventListener('click', () => setLive(!state.live));

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
  const r = el.viewport.getBoundingClientRect();
  switch (e.key) {
    case ' ': e.preventDefault(); play(1); break;
    case 'ArrowLeft': e.preventDefault(); step(e.shiftKey ? -10 : -1); break;
    case 'ArrowRight': e.preventDefault(); step(e.shiftKey ? 10 : 1); break;
    case 'Home': step(-state.times.length); break;
    case 'End': step(state.times.length); break;
    case 'r': case 'R': play(-1); break;
    case 'l': case 'L': setLive(!state.live); break;
    case 'g': case 'G': setMode(state.mode === 'grid' ? 'single' : 'grid'); break;
    case '+': case '=': zoomAt(r.width / 2, r.height / 2, 1.25); break;
    case '-': zoomAt(r.width / 2, r.height / 2, 0.8); break;
    case '0': resetZoom(); break;
    default: return;
  }
});

// ---------------------------------------------------------------- start

(async function main() {
  const wantLive = readHash();
  try {
    state.index = (await getJSON('index.json')) || state.index;
  } catch (e) {
    el.empty.hidden = false;
    el.empty.textContent = 'Cannot load index: ' + e.message;
    return;
  }
  fillCameras();
  fillDays();
  el.single.hidden = state.mode !== 'single';
  el.grid.hidden = state.mode !== 'grid';
  el.modeSingle.setAttribute('aria-pressed', String(state.mode === 'single'));
  el.modeGrid.setAttribute('aria-pressed', String(state.mode === 'grid'));
  el.camera.disabled = state.mode === 'grid';
  await loadView({ keepTime: false });
  resizeCanvas();
  if (wantLive) setLive(true);
  updateButtons();
})();
