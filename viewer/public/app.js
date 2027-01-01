/* TimeLens viewer: timelapse playback of stored webcam frames.
 *
 * Data (all relative to MEDIA):
 *   daily/<cam>.json                 {days: {YYYY-MM-DD: frame closest to noon}}
 *   index.json                       {cameras: [{id, label, group?}], days: {cam: [UTC days]}, usage?}
 *   manifests/<cam>/<UTC day>.json   {frames: [{t, key, w, h, ...}]}, or for days
 *                                    compacted into a video: {video: {key, fps},
 *                                    frames: [{t, vi (frame index in the video), ...}]}
 *   status/<cam>.json                {offline_since, last_success, ...}
 *   frames/..., videos/...           JPEG files, daily MP4 videos
 * Opened from disk (an export, file://), JSON comes from <path>.js files instead
 * (TIMELENS_JSONP), because browsers do not allow fetch() there.
 * Days in the UI are local days in Europe/Sofia; a local day spans two UTC days.
 */
'use strict';

const MEDIA = 'media/';
const TZ = 'Europe/Sofia';
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const LIVE_REFRESH_MS = 60e3;
// Phones/tablets: keep far fewer decoded full-resolution frames in memory
// (a 3200x1800 frame is ~23 MB decoded; iOS Safari kills pages that use too much).
const IS_TOUCH = matchMedia('(pointer: coarse)').matches || /[?&]touch\b/.test(location.search);
const PRELOAD_AHEAD = IS_TOUCH ? 10 : 24;
const PRELOAD_CONCURRENCY = 6;
const CACHE_LIMIT = IS_TOUCH ? 24 : 160;
// Playback waits (instead of stuttering) until this many frames ahead are loaded.
const BUFFER_FRAMES = IS_TOUCH ? 6 : 12;
const GRID_STALE_MS = 15 * 60e3;
const MAX_ZOOM = 24;

const $ = (id) => document.getElementById(id);
const el = {
  camera: $('camera'), group: $('group'), day: $('day'), density: $('density'), status: $('status'),
  modeSingle: $('modeSingle'), modeGrid: $('modeGrid'),
  single: $('single'), grid: $('grid'), viewport: $('viewport'),
  empty: $('empty'), zoomHud: $('zoomHud'),
  prev: $('prev'), next: $('next'), play: $('play'), reverse: $('reverse'),
  speed: $('speed'), live: $('live'), time: $('time'), counter: $('counter'), timePick: $('timePick'),
  timeline: $('timeline'), timelineCanvas: $('timelineCanvas'),
  help: $('help'), helpBtn: $('helpBtn'), flash: $('flash'),
  offlineBadge: $('offlineBadge'), usage: $('usage'), helpUsage: $('helpUsage'),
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
const fmtDayTime = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtDM = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });

const localDay = (ms) => fmtDate.format(ms);          // YYYY-MM-DD in Sofia
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => utcDay(Date.parse(day + 'T12:00:00Z') + n * DAY);

function tzOffset(ms) {  // Sofia offset from UTC in ms at instant ms
  const p = Object.fromEntries(fmtParts.formatToParts(ms).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
function sofiaToMs(day, hm) {  // 'YYYY-MM-DD', 'HH:MM' Sofia time -> epoch ms
  const guess = Date.parse(`${day}T${hm}:00Z`);
  return guess - tzOffset(guess - tzOffset(guess));
}
function localMidnight(day) {  // epoch ms of 00:00 Sofia time on local day
  const guess = Date.parse(day + 'T00:00:00Z');
  return guess - tzOffset(guess - 3 * HOUR);
}

// ---------------------------------------------------------------- data

const state = {
  index: { cameras: [], days: {} },
  mode: 'grid',
  group: '',             // '' = all groups
  cam: null,
  day: null,             // local day YYYY-MM-DD, or a period: 'range:7', 'range:30', 'range:all'
  density: 'all',        // in a period: 'all' frames, 1 per 'hour', 1 per 'day'
  viewDays: [],          // local days in view, oldest first
  frames: new Map(),     // cam -> [{t, key, w, h}] for the days in view
  times: [],             // playback timeline (ms)
  idx: 0,
  dir: 0,                // 0 paused, 1 forward, -1 backward
  fps: 10,
  live: false,
  status: new Map(),
};

const OFFLINE = location.protocol === 'file:';
const jsonp = new Map();
window.TIMELENS_JSONP = (path, data) => jsonp.set(path, data);
function getJSONP(path) {
  if (jsonp.has(path)) return Promise.resolve(jsonp.get(path));
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = MEDIA + path + '.js';
    s.onload = () => { s.remove(); resolve(jsonp.get(path) ?? null); };
    s.onerror = () => { s.remove(); resolve(null); };
    document.head.append(s);
  });
}

async function getJSON(path) {
  if (OFFLINE) return getJSONP(path);
  const res = await fetch(MEDIA + path, { cache: 'no-cache' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const cameraLabel = (id) => (state.index.cameras.find((c) => c.id === id) || { label: id }).label;
const OTHER_GROUP = 'Other';
const groupOf = (c) => c.group || OTHER_GROUP;

// Groups in order of first appearance; empty when no camera has a group.
function groups() {
  if (!state.index.cameras.some((c) => c.group)) return [];
  return [...new Set(state.index.cameras.map(groupOf))];
}

// Cameras of the selected group (all when none), ordered by group.
function visibleCameras() {
  const gs = groups();
  const cams = state.index.cameras.filter((c) => !state.group || groupOf(c) === state.group);
  return gs.length ? cams.slice().sort((a, b) => gs.indexOf(groupOf(a)) - gs.indexOf(groupOf(b))) : cams;
}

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

// Periods offered above the single days in the day menu.
const RANGES = [['range:7', 'Last 7 days', 'all'], ['range:30', 'Last 30 days', 'hour'], ['range:all', 'All days', 'day']];
const isRange = (d) => typeof d === 'string' && d.startsWith('range:');

function viewDays() {  // local days in view, oldest first
  if (!isRange(state.day)) return [state.day];
  const days = availableDays();             // newest first
  if (state.day === 'range:all' || !days.length) return days.slice().reverse();
  const first = addDays(days[0], -(+state.day.slice(6) - 1));   // counted back from the newest day
  return days.filter((d) => d >= first).reverse();
}

// Manifests of finished UTC days do not change (until compaction, which keeps
// the same frames), so a period does not fetch them again on every refresh.
const manifestCache = new Map();
function getManifest(cam, utcD) {
  const path = `manifests/${cam}/${utcD}.json`;
  const done = utcD < utcDay(Date.now());
  if (done && manifestCache.has(path)) return manifestCache.get(path);
  const p = getJSON(path).catch((e) => { console.warn(e); manifestCache.delete(path); return null; });
  if (done) manifestCache.set(path, p);
  return p;
}

// daily/<cam>.json: one frame per local day (closest to noon), kept by capture.
async function loadDaily(cam, want) {
  const d = await getJSON(`daily/${cam}.json`).catch((e) => { console.warn(e); return null; });
  if (!d || !d.days) return null;
  const frames = [];
  for (const [day, f] of Object.entries(d.days)) {
    if (!want.has(day)) continue;
    const t = Date.parse(f.t);
    if (f.key) frames.push({ t, key: f.key, thumb: f.thumb || null, w: f.w, h: f.h });
    else if (f.video && f.vi != null) frames.push({ t, key: null, video: f.video, vi: f.vi, w: f.w, h: f.h });
  }
  return frames.sort((a, b) => a.t - b.t);
}

async function loadFrames(cam, days) {
  const want = new Set(days);
  if (isRange(state.day) && state.density === 'day') {
    const daily = await loadDaily(cam, want);
    if (daily) return daily;   // else (no daily file yet, old export): from the manifests
  }
  // Local day D = parts of UTC days D-1 and D.
  const known = new Set((state.index.days || {})[cam] || []);
  const utc = [...new Set(days.flatMap((d) => [addDays(d, -1), d]))].filter((d) => known.has(d));
  const lists = await Promise.all(utc.map((d) => getManifest(cam, d)));
  const frames = [];
  for (const m of lists) {
    const video = m && m.video;
    for (const f of (m && m.frames) || []) {
      const t = Date.parse(f.t);
      if (!want.has(localDay(t))) continue;
      if (f.key) frames.push({ t, key: f.key, thumb: f.thumb || null, w: f.w, h: f.h });
      else if (video && f.vi != null) frames.push({ t, key: null, video, vi: f.vi, w: f.w, h: f.h });
    }
  }
  frames.sort((a, b) => a.t - b.t);
  return isRange(state.day) ? thin(frames, state.density) : frames;
}

// Fewer frames for long periods: the first frame of each hour, or the frame
// closest to noon of each day.
function thin(frames, density) {
  if (density === 'hour') {
    let last = null;
    return frames.filter((f) => { const h = Math.floor(f.t / HOUR); if (h === last) return false; last = h; return true; });
  }
  if (density === 'day') {
    const best = new Map();
    for (const f of frames) {
      const d = localDay(f.t);
      const dist = Math.abs(f.t - (localMidnight(d) + 12 * HOUR));
      const b = best.get(d);
      if (!b || dist < b.dist) best.set(d, { f, dist });
    }
    return [...best.values()].map((b) => b.f);
  }
  return frames;
}

async function loadStatus(cams) {
  await Promise.all(cams.map(async (c) => {
    try { state.status.set(c, await getJSON(`status/${c}.json`)); } catch { /* ignore */ }
  }));
}

function camsInView() {
  return state.mode === 'grid' ? visibleCameras().map((c) => c.id) : [state.cam];
}

async function loadView({ keepTime = true } = {}) {
  const cams = camsInView();
  const prevT = state.times[state.idx];
  state.viewDays = viewDays();
  const lists = await Promise.all(cams.map((c) => loadFrames(c, state.viewDays)));
  state.frames = new Map(cams.map((c, i) => [c, lists[i]]));
  const all = new Set();
  for (const list of lists) for (const f of list) all.add(f.t);
  state.times = [...all].sort((a, b) => a - b);
  if (isRange(state.day) && state.density !== 'all') {
    // one step per hour / day: the latest frame time in it, so every camera's
    // frame of that hour / day is at or before the step
    const bucket = state.density === 'day' ? (t) => localDay(t) : (t) => Math.floor(t / HOUR);
    const last = new Map();
    for (const t of state.times) last.set(bucket(t), t);
    state.times = [...last.values()];
  }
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
        (img.decode ? img.decode() : Promise.resolve()).catch(() => {}).finally(() => { entry.done = true; inflight--; pump(); resolve(img); });
      };
      img.onerror = () => { entry.done = true; inflight--; pump(); cache.delete(key); resolve(null); };
      img.src = MEDIA + key;
    };
    queue.push(start);
    pump();
  });
  cache.set(key, entry);
  while (cache.size > cacheLimit()) cache.delete(cache.keys().next().value);
  return entry.ready;
}
// Enough for the read-ahead of every camera in view (grid thumbnails are small).
const cacheLimit = () => Math.max(CACHE_LIMIT, camsInView().length * (PRELOAD_AHEAD + BUFFER_FRAMES + 4));

function pump() {
  while (inflight < PRELOAD_CONCURRENCY && queue.length) queue.shift()();
}

// ---------------------------------------------------------------- archived days (video)
// A compacted day is one MP4 per camera; a frame is shown by seeking a hidden
// <video> to it and copying the picture to a canvas (which then stands in for
// an <img>). Requests for one video are served in order; a newer request makes
// older, not yet started ones obsolete.

const VIDEO_LIMIT = 12;
const videos = new Map();   // video key -> {el, canvas, fps, ready, chain, token}
const CODEC_TYPES = { av1: 'video/mp4; codecs="av01.0.08M.08"', h264: 'video/mp4; codecs="avc1.640033"' };
let videoWarned = false;

function videoWarn(v) {
  if (videoWarned) return;
  videoWarned = true;
  flash(`This browser cannot play the archived ${(v.codec || 'video').toUpperCase()} video`, 4000);
}

function videoFor(v) {
  let e = videos.get(v.key);
  if (e) { videos.delete(v.key); videos.set(v.key, e); return e; }
  if (v.codec && CODEC_TYPES[v.codec] && !document.createElement('video').canPlayType(CODEC_TYPES[v.codec])) videoWarn(v);
  const el = document.createElement('video');
  el.muted = true; el.playsInline = true; el.preload = 'auto';
  e = { el, canvas: document.createElement('canvas'), fps: v.fps || 10, chain: Promise.resolve(null), token: 0 };
  e.ready = new Promise((resolve) => {
    el.addEventListener('loadeddata', () => resolve(true), { once: true });
    el.addEventListener('error', () => { videoWarn(v); resolve(false); }, { once: true });
  });
  el.src = MEDIA + v.key;
  videos.set(v.key, e);
  while (videos.size > VIDEO_LIMIT) {
    const [k, old] = videos.entries().next().value;
    old.el.removeAttribute('src'); old.el.load();
    videos.delete(k);
  }
  return e;
}

function seekTo(el, time) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timeout); el.removeEventListener('seeked', done); resolve(); };
    const timeout = setTimeout(done, 5000);
    el.addEventListener('seeked', done);
    el.currentTime = time;
  });
}

function videoFrame(f) {
  const e = videoFor(f.video);
  const token = ++e.token;
  e.chain = e.chain.then(async () => {
    if (token !== e.token || !(await e.ready)) return null;
    const time = (f.vi + 0.5) / e.fps;
    if (e.shown !== f.vi) await seekTo(e.el, time);
    if (token !== e.token) return null;
    const w = e.el.videoWidth, h = e.el.videoHeight;
    if (e.canvas.width !== w || e.canvas.height !== h) { e.canvas.width = w; e.canvas.height = h; }
    e.canvas.getContext('2d').drawImage(e.el, 0, 0);
    e.canvas.naturalWidth = w; e.canvas.naturalHeight = h;   // same API as an <img>
    e.shown = f.vi;
    return e.canvas;
  }).catch(() => null);
  return e.chain;
}

// The grid shows small thumbnails when the frame has one; single view the full frame.
const imageKey = (f) => (state.mode === 'grid' && f.thumb ? f.thumb : f.key);
function loadFrame(f) {
  if (f.key) {
    const k = imageKey(f);
    // thumbnail missing or blocked -> fall back to the full frame
    return k === f.key ? loadImage(k) : loadImage(k).then((img) => img || loadImage(f.key));
  }
  return f.video ? videoFrame(f) : Promise.resolve(null);
}

// Frames of the next n timeline steps for every camera in view (images only).
function framesAhead(fromIdx, dir, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const j = fromIdx + i * dir;
    if (j < 0 || j >= state.times.length) break;
    for (const cam of camsInView()) {
      const f = frameAt(cam, state.times[j]);
      if (f && f.key) out.push(imageKey(f));
    }
  }
  return out;
}
const isLoaded = (key) => { const e = cache.get(key); return !!(e && e.done); };

// Near the end of the timeline (or the start, when playing backwards) also
// fetch the frames playback restarts from, so Play starts without buffering.
function preloadWrap(idx) {
  const n = state.times.length;
  if (n < 2) return;
  const dir = state.dir || 1;
  const keys = dir > 0
    ? (idx >= n - 1 - PRELOAD_AHEAD ? framesAhead(0, 1, BUFFER_FRAMES) : [])
    : (idx <= PRELOAD_AHEAD ? framesAhead(n - 1, -1, BUFFER_FRAMES) : []);
  for (const k of keys) loadImage(k);   // also keeps them fresh in the cache
}

function preload(fromIdx, dir) {
  const step = dir < 0 ? -1 : 1;
  for (let i = 1; i <= PRELOAD_AHEAD; i++) {
    const j = fromIdx + i * step;
    if (j < 0 || j >= state.times.length) break;
    for (const cam of camsInView()) {
      const f = frameAt(cam, state.times[j]);
      if (f && f.key && !cache.has(imageKey(f))) loadImage(imageKey(f));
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
  try { el.viewport.setPointerCapture(e.pointerId); } catch { /* synthetic or already released */ }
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

// ---------------------------------------------------------------- touch gestures
// tap: show/hide controls (phone landscape); double-tap: reset zoom;
// swipe (not zoomed): left/right = next/previous frame, up/down = next/previous camera.

const TAP_MS = 300, TAP_MOVE = 12, SWIPE_MIN = 50, SWIPE_MS = 700;
let gesture = null, lastTap = null, tapTimer = null;

function gestureStart(e) {
  if (e.pointerType === 'mouse') return;
  if (pointers.size === 1) gesture = { x: e.clientX, y: e.clientY, t: performance.now(), multi: false };
  else if (gesture) gesture.multi = true;
}
function gestureEnd(e) {
  if (e.pointerType === 'mouse' || !gesture || pointers.size) return;
  const g = gesture;
  gesture = null;
  if (g.multi) return;
  const dx = e.clientX - g.x, dy = e.clientY - g.y, dt = performance.now() - g.t;
  if (Math.hypot(dx, dy) < TAP_MOVE && dt < TAP_MS) { onTap(e); return; }
  const zoomed = view.img && view.scale > view.fit * 1.01;
  if (zoomed || dt > SWIPE_MS) return;
  if (Math.abs(dx) > SWIPE_MIN && Math.abs(dx) > 1.5 * Math.abs(dy)) step(dx < 0 ? 1 : -1);
  else if (Math.abs(dy) > SWIPE_MIN && Math.abs(dy) > 1.5 * Math.abs(dx)) {
    selectCamera(visibleCameras().findIndex((c) => c.id === state.cam) + (dy < 0 ? 1 : -1));
  }
}
function onTap(e) {
  const now = performance.now();
  if (lastTap && now - lastTap.t < TAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
    clearTimeout(tapTimer);
    lastTap = null;
    resetZoom();
    return;
  }
  lastTap = { t: now, x: e.clientX, y: e.clientY };
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => { lastTap = null; toggleChrome(); }, TAP_MS);
}
el.viewport.addEventListener('pointerdown', gestureStart);
el.viewport.addEventListener('pointerup', gestureEnd);
el.viewport.addEventListener('pointercancel', () => { gesture = null; });

// Phone in landscape: the frame fills the screen, controls float on top and
// are shown/hidden with a tap.
const phoneLandscape = matchMedia('(orientation: landscape) and (max-height: 500px)');
function toggleChrome(show) {
  if (!phoneLandscape.matches) return;
  const hidden = document.body.classList.contains('chrome-hidden');
  document.body.classList.toggle('chrome-hidden', show === undefined ? !hidden : !show);
}
phoneLandscape.addEventListener('change', () => document.body.classList.remove('chrome-hidden'));
new ResizeObserver(resizeCanvas).observe(el.viewport);

// ---------------------------------------------------------------- grid view

function buildGrid() {
  el.grid.replaceChildren();
  if (state.mode !== 'grid') return;
  const showGroup = !state.group && groups().length > 1;
  for (const c of visibleCameras()) {
    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.dataset.cam = c.id;
    tile.innerHTML = '<img alt=""><canvas hidden></canvas><span class="label"></span><span class="age"></span><span class="offline" hidden></span>';
    tile.querySelector('.label').textContent = showGroup ? `${groupOf(c)} \u00b7 ${c.label}` : c.label;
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
    const img = f && await loadFrame(f);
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
      return f ? loadFrame(f).then((img) => ({ f, img })) : null;
    }));
    if (token !== showToken) return;
    tiles.forEach((tile, i) => {
      const r = imgs[i];
      const img = tile.querySelector('img');
      const cv = tile.querySelector('canvas');
      const age = tile.querySelector('.age');
      const fromVideo = r && r.img instanceof HTMLCanvasElement;
      cv.hidden = !fromVideo;
      img.hidden = fromVideo;
      if (fromVideo) {
        if (cv.width !== r.img.width || cv.height !== r.img.height) { cv.width = r.img.width; cv.height = r.img.height; }
        cv.getContext('2d').drawImage(r.img, 0, 0);
      }
      if (r && r.img) {
        if (!fromVideo && img.getAttribute('src') !== r.img.src) img.src = r.img.src;
        age.textContent = Math.abs(r.f.t - t) > GRID_STALE_MS ? (isRange(state.day) ? fmtDayTime : fmtHM).format(r.f.t) : '';
      } else {
        img.removeAttribute('src');
        age.textContent = 'no frame';
      }
    });
  }

  state.idx = idx;
  setClock(idx);
  drawTimeline();
  updateHash();
  preload(idx, state.dir || 1);
  preloadWrap(idx);
}

function offlineText(cam) {
  const s = state.status.get(cam);
  if (!s || !s.offline_since) return '';
  const since = Date.parse(s.offline_since);
  return `Offline since ${fmtDayLabel.format(since)} ${fmtHM.format(since)}`;
}

function renderStatus() {
  const msgs = [];
  for (const cam of camsInView()) {
    const txt = offlineText(cam);
    if (txt) msgs.push(state.mode === 'grid' ? `${cameraLabel(cam)}: ${txt.toLowerCase()}` : txt);
  }
  el.status.hidden = !msgs.length;
  el.status.textContent = msgs.join(' | ');
  // the same, on the camera itself
  el.grid.querySelectorAll('.tile').forEach((tile) => {
    const badge = tile.querySelector('.offline');
    const txt = offlineText(tile.dataset.cam);
    badge.textContent = txt;
    badge.hidden = !txt;
    tile.classList.toggle('is-offline', !!txt);
  });
  const txt = state.mode === 'single' ? offlineText(state.cam) : '';
  el.offlineBadge.textContent = txt;
  el.offlineBadge.hidden = !txt;
}

// storage used in the bucket vs the free tier (index.json "usage", refreshed hourly by capture)
function fmtBytes(b) {
  if (b >= 1e9) return `${+(b / 1e9).toFixed(b >= 1e10 ? 1 : 2)} GB`;
  if (b >= 1e6) return `${Math.round(b / 1e6)} MB`;
  return `${Math.round(b / 1e3)} KB`;
}
function renderUsage() {
  const u = state.index && state.index.usage;
  if (OFFLINE || !u || !u.bytes) { el.usage.hidden = el.helpUsage.hidden = true; return; }
  const free = u.free_bytes || 10e9;
  const left = free - u.bytes;
  const pct = Math.round((u.bytes / free) * 100);
  const short = `Storage ${fmtBytes(u.bytes)} / ${fmtBytes(free)}`;
  const long = left >= 0
    ? `Storage: ${fmtBytes(u.bytes)} used of ${fmtBytes(free)} free (${pct}%), ${fmtBytes(left)} left`
    : `Storage: ${fmtBytes(u.bytes)} used, ${fmtBytes(-left)} over the ${fmtBytes(free)} free tier`;
  const when = u.updated ? ` \u00b7 ${u.objects} files, checked ${fmtHM.format(Date.parse(u.updated))}` : '';
  el.usage.textContent = left >= 0 ? `${short} \u00b7 ${fmtBytes(left)} left` : `${short} \u00b7 over free tier`;
  el.usage.title = long + when;
  el.usage.classList.toggle('warn', pct >= 80);
  el.helpUsage.textContent = long + when;
  el.usage.hidden = el.helpUsage.hidden = false;
}

// ---------------------------------------------------------------- timeline

function timelineRange() {
  const days = state.viewDays.length ? state.viewDays : [state.day];
  const day0 = localMidnight(days[0]);
  const day1 = localMidnight(addDays(days[days.length - 1], 1));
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
  const minutes = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 7 * 1440, 14 * 1440, 28 * 1440, 91 * 1440];
  const spanMin = (r1 - r0) / 60e3;
  const step = (minutes.find((m) => (w / (spanMin / m)) >= 70) || minutes[minutes.length - 1]) * 60e3;
  const off = tzOffset(r0);   // ticks on Sofia hours / midnights
  g.font = '11px system-ui, sans-serif';
  g.textBaseline = 'top';
  for (let t = Math.ceil((r0 + off) / step) * step - off; t <= r1; t += step) {
    const xx = Math.round(x(t)) + 0.5;
    const midnight = fmtHM.format(t) === '00:00';
    g.strokeStyle = midnight && spanMin > 1440 ? '#3d4757' : '#2b3340';
    g.beginPath(); g.moveTo(xx, 0); g.lineTo(xx, h); g.stroke();
    g.fillStyle = '#8b96a5';
    g.fillText(step >= DAY || (midnight && spanMin > 1440) ? fmtDM.format(t) : fmtHM.format(t), xx + 3, 2);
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

// Seeking: the playhead and clock move at once; the frame itself is loaded
// only when the pointer rests, so a drag doesn't queue a download per pixel.
function setClock(idx) {
  const t = state.times[idx];
  el.time.textContent = isRange(state.day) ? fmtDayTime.format(t) : fmtTime.format(t);
  el.counter.textContent = `${idx + 1} / ${state.times.length}`;
}
let seekTimer = 0;
function seekIdx(idx, delay) {
  const n = state.times.length;
  if (!n) return;
  idx = Math.max(0, Math.min(n - 1, idx));
  setLive(false);
  state.idx = idx;
  setClock(idx);
  drawTimeline();
  clearTimeout(seekTimer);
  seekTimer = setTimeout(() => show(idx), delay);
}
function idxAtX(clientX) {
  const r = el.timeline.getBoundingClientRect();
  const [r0, r1] = timelineRange();
  return nearestIndex(state.times, r0 + ((clientX - r.left) / r.width) * (r1 - r0));
}
// Mouse: the playhead follows the pointer. Touch: a tap jumps there; a drag
// moves relative to where it started, at least 8 px per frame, so single
// frames can be picked even when a day has ~150 of them on a narrow screen.
const TOUCH_STEP_PX = 8, TAP_SLOP_PX = 6;
let scrub = null;
el.timeline.addEventListener('pointerdown', (e) => {
  if (!state.times.length) return;
  try { el.timeline.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
  pause();
  scrub = { touch: e.pointerType !== 'mouse', x: e.clientX, idx: state.idx, moved: false };
  if (!scrub.touch) seekIdx(idxAtX(e.clientX), 40);
});
el.timeline.addEventListener('pointermove', (e) => {
  if (!scrub) return;
  if (!scrub.touch) return seekIdx(idxAtX(e.clientX), 40);
  const dx = e.clientX - scrub.x;
  if (!scrub.moved && Math.abs(dx) < TAP_SLOP_PX) return;
  scrub.moved = true;
  const px = Math.max(TOUCH_STEP_PX, el.timeline.clientWidth / state.times.length);
  seekIdx(scrub.idx + Math.round(dx / px), 150);
});
el.timeline.addEventListener('pointerup', (e) => {
  if (scrub && scrub.touch && !scrub.moved) seekIdx(idxAtX(e.clientX), 0);
  else if (scrub) seekIdx(state.idx, 0);
  scrub = null;
});
el.timeline.addEventListener('pointercancel', () => { scrub = null; });

// Tapping the clock opens the native time picker (date and time in a period).
el.timePick.addEventListener('focus', syncTimePick);
el.timePick.addEventListener('pointerdown', syncTimePick);
function syncTimePick() {
  if (!state.times.length) return;
  const t = state.times[state.idx];
  const p = Object.fromEntries(fmtParts.formatToParts(t).map((x) => [x.type, x.value]));
  const hm = `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
  if (isRange(state.day)) {
    el.timePick.type = 'datetime-local';
    el.timePick.value = `${p.year}-${p.month}-${p.day}T${hm}`;
  } else {
    el.timePick.type = 'time';
    el.timePick.value = hm;
  }
}
el.timePick.addEventListener('change', () => {
  const v = el.timePick.value;
  if (!v || !state.times.length) return;
  pause();
  const t = v.includes('T') ? sofiaToMs(v.slice(0, 10), v.slice(11, 16)) : sofiaToMs(state.day, v);
  seekIdx(nearestIndex(state.times, t), 0);
  el.timePick.blur();   // give the keys back to the viewer
});
new ResizeObserver(drawTimeline).observe(el.timeline);

// ---------------------------------------------------------------- playback

let timer = null;
let tickToken = 0;   // a new play/pause makes a waiting tick obsolete
function play(dir) {
  setLive(false);
  if (state.dir === dir) { pause(); return; }
  const n = state.times.length;
  if (dir > 0 && state.idx >= n - 1) state.idx = -1;   // the first tick shows frame 0
  if (dir < 0 && state.idx <= 0) state.idx = n;
  state.dir = dir;
  tickToken++;
  updateButtons();
  tick();
}
function pause() {
  state.dir = 0;
  tickToken++;
  clearTimeout(timer);
  updateButtons();
}
async function tick() {
  if (!state.dir) return;
  const token = tickToken;
  const started = performance.now();
  const next = state.idx + state.dir;
  if (next < 0 || next >= state.times.length) { pause(); return; }
  if (!framesAhead(next, state.dir, 1).every(isLoaded)) {
    // Network is behind: wait until a few frames ahead are there, then go on.
    const dir = state.dir;
    el.counter.textContent = 'buffering\u2026';
    await Promise.all(framesAhead(next, dir, BUFFER_FRAMES).map(loadImage));
    if (token !== tickToken) return;
  }
  await show(next);
  if (!state.dir || token !== tickToken) return;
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
    if (!isRange(state.day) && state.day !== today && availableDays().includes(today)) {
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
    renderUsage();
    fillDays();
    await loadView();
  } catch (e) { console.warn(e); }
}

// ---------------------------------------------------------------- controls & state

function fillGroups() {
  const gs = groups();
  if (!gs.includes(state.group)) state.group = '';
  el.group.hidden = !gs.length;
  el.group.replaceChildren(new Option('All groups', ''), ...gs.map((g) => new Option(g, g)));
  el.group.value = state.group;
}
function fillCameras() {
  const cams = visibleCameras();
  const gs = groups();
  if (!state.group && gs.length > 1) {
    el.camera.replaceChildren(...gs.map((g) => {
      const og = document.createElement('optgroup');
      og.label = g;
      og.append(...cams.filter((c) => groupOf(c) === g).map((c) => new Option(c.label, c.id)));
      return og;
    }));
  } else {
    el.camera.replaceChildren(...cams.map((c) => new Option(c.label, c.id)));
  }
  if (!cams.some((c) => c.id === state.cam)) state.cam = cams[0]?.id || null;
  el.camera.value = state.cam;
}
function setGroup(g) {
  state.group = g;
  el.group.value = g;
  fillCameras();
  view.img = null; view.size = '';
  loadView();
}
function cycleGroup(d) {
  const all = ['', ...groups()];
  if (all.length < 2) return;
  const i = (all.indexOf(state.group) + d + all.length) % all.length;
  setGroup(all[i]);
  flash(all[i] || 'All groups');
}
function fillDays() {
  const days = availableDays();
  const cur = state.day;
  const opts = [];
  if (days.length > 1) {
    const og = document.createElement('optgroup');
    og.label = 'Period';
    og.append(...RANGES.map(([v, label]) => new Option(label, v)));
    opts.push(og);
  }
  const og = document.createElement('optgroup');
  og.label = 'Day';
  og.append(...days.map((d) => new Option(fmtDayLabel.format(localMidnight(d) + 12 * HOUR), d)));
  opts.push(og);
  el.day.replaceChildren(...opts);
  const ok = days.includes(cur) || (isRange(cur) && days.length > 1 && RANGES.some(([v]) => v === cur));
  state.day = ok ? cur : (days[0] || localDay(Date.now()));
  el.day.value = state.day;
  el.density.hidden = !isRange(state.day);
  el.density.value = state.density;
}
function setDay(day) {
  setLive(false);
  if (isRange(day) && day !== state.day) {
    state.density = RANGES.find(([v]) => v === day)[2];   // sensible default per period
    el.density.value = state.density;
  }
  state.day = day;
  el.day.value = day;
  el.density.hidden = !isRange(day);
  state.times = [];
  loadView({ keepTime: false });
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
    if (state.group) p.set('group', state.group);
    p.set('day', state.day);
    if (isRange(state.day)) p.set('density', state.density);
    if (state.times.length && !state.live) p.set('t', new Date(state.times[state.idx]).toISOString());
    if (state.live) p.set('live', '1');
    history.replaceState(null, '', '#' + p.toString());
  }, 300);
}
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (p.get('mode') === 'single') state.mode = 'single';
  if (p.get('cam')) state.cam = p.get('cam');
  if (p.get('group')) state.group = p.get('group');
  if (p.get('day')) state.day = p.get('day');
  if (['all', 'hour', 'day'].includes(p.get('density'))) state.density = p.get('density');
  if (p.get('t')) state.pendingT = Date.parse(p.get('t'));
  return p.get('live') === '1' || !p.get('t');
}

el.camera.addEventListener('change', () => { state.cam = el.camera.value; view.img = null; view.size = ''; loadView(); });
el.group.addEventListener('change', () => setGroup(el.group.value));
el.day.addEventListener('change', () => setDay(el.day.value));
el.density.addEventListener('change', () => { state.density = el.density.value; loadView(); });
el.modeSingle.addEventListener('click', () => setMode('single'));
el.modeGrid.addEventListener('click', () => setMode('grid'));
el.play.addEventListener('click', () => play(1));
el.reverse.addEventListener('click', () => play(-1));
el.prev.addEventListener('click', () => step(-1));
el.next.addEventListener('click', () => step(1));
el.speed.addEventListener('change', () => { state.fps = +el.speed.value; });
el.live.addEventListener('click', () => setLive(!state.live));

// ---------------------------------------------------------------- keyboard

const SPEEDS = [...el.speed.options].map((o) => +o.value);

function changeSpeed(d) {
  const i = Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(state.fps) + d));
  state.fps = SPEEDS[i];
  el.speed.value = String(state.fps);
  flash(`${state.fps} fps`);
}

function jumpTime(deltaMs) {
  if (!state.times.length) return;
  pause(); setLive(false);
  let i = nearestIndex(state.times, state.times[state.idx] + deltaMs);
  if (i === state.idx) i += Math.sign(deltaMs);
  show(i);
}

function selectCamera(i) {
  const cams = visibleCameras();
  if (!cams.length) return;
  const c = cams[((i % cams.length) + cams.length) % cams.length];
  state.cam = c.id;
  el.camera.value = c.id;
  flash(c.label);
  if (state.mode === 'grid') { setMode('single'); return; }
  view.img = null; view.size = '';
  loadView();
}

function changeDay(d) {  // d = -1 older, +1 newer; walks the menu: periods above the newest day
  const items = [...el.day.options].map((o) => o.value);   // periods (longest last), then days newest first
  const ranges = items.filter(isRange).reverse();          // All, 30, 7
  const order = [...ranges, ...items.filter((v) => !isRange(v))];   // newer = towards the front
  const i = order.indexOf(state.day) - d;
  if (i < 0 || i >= order.length) { flash(d < 0 ? 'No older day' : 'No newer day'); return; }
  setDay(order[i]);
  flash(el.day.selectedOptions[0]?.text || state.day);
}

function panBy(dx, dy) {
  if (state.mode !== 'single' || !view.img) return;
  const r = el.viewport.getBoundingClientRect();
  view.tx -= dx * r.width * 0.15;
  view.ty -= dy * r.height * 0.15;
  clampView();
  draw();
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.();
}

let flashTimer = null;
function flash(text, ms = 900) {
  el.flash.textContent = text;
  el.flash.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.flash.hidden = true; }, ms);
}

const SHORTCUTS = [
  ['Playback', [
    [['Space'], 'Play / pause'],
    [['R'], 'Play backwards'],
    [['\u2190', '\u2192'], 'Previous / next frame'],
    [['Shift', '\u2190', '\u2192'], '10 frames back / forward'],
    [['\u2193', '\u2191'], '1 hour back / forward'],
    [['Home', 'End'], 'First / last frame of the day'],
    [['[', ']'], 'Slower / faster'],
    [['L'], 'Live (latest frame, auto refresh)'],
    [['T'], 'Go to a time (or click the clock)'],
  ]],
  ['Navigation', [
    [['C', 'Shift C'], 'Next / previous camera'],
    [['1', '\u2026', '9'], 'Camera by number'],
    [[',', '.'], 'Previous / next day (after the newest: last 7 / 30 / all days)'],
    [['G'], 'Toggle grid / single camera'],
    [['Esc'], 'Back to the grid'],
    [['M', 'Shift M'], 'Next / previous group (mountain)'],
  ]],
  ['View', [
    [['+', '\u2212'], 'Zoom in / out'],
    [['W', 'A', 'S', 'D'], 'Pan when zoomed'],
    [['0'], 'Reset zoom'],
    [['F'], 'Fullscreen'],
    [['?'], 'Show / hide this help'],
  ]],
];

const GESTURES = [
  ['Picture', [
    [['Pinch'], 'Zoom in / out'],
    [['Drag'], 'Pan when zoomed'],
    [['Double-tap'], 'Reset zoom'],
    [['Swipe \u2190 \u2192'], 'Next / previous frame'],
    [['Swipe \u2191 \u2193'], 'Next / previous camera'],
    [['Tap'], 'Show / hide controls (landscape)'],
  ]],
  ['Timeline', [
    [['Tap'], 'Jump to that time'],
    [['Drag'], 'Step frame by frame (8 px per frame)'],
    [['Tap the clock'], 'Pick an exact time'],
  ]],
];

function buildHelp() {
  const body = el.help.querySelector('.help-body');
  body.replaceChildren();
  document.getElementById('helpTitle').textContent = IS_TOUCH ? 'Touch gestures' : 'Keyboard shortcuts';
  for (const [title, rows] of (IS_TOUCH ? GESTURES : SHORTCUTS)) {
    const h = document.createElement('h3');
    h.textContent = title;
    const dl = document.createElement('dl');
    for (const [keys, desc] of rows) {
      const dt = document.createElement('dt');
      for (const k of keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = k;
        dt.append(kbd);
      }
      const dd = document.createElement('dd');
      dd.textContent = desc;
      dl.append(dt, dd);
    }
    const section = document.createElement('section');
    section.append(h, dl);
    body.append(section);
  }
}
function toggleHelp(show = el.help.hidden) { el.help.hidden = !show; }
el.helpBtn.addEventListener('click', () => toggleHelp());
el.help.addEventListener('click', (e) => { if (e.target === el.help || e.target.closest('.help-close')) toggleHelp(false); });
buildHelp();

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!el.help.hidden) {
    if (e.key === 'Escape' || e.key === '?') { e.preventDefault(); toggleHelp(false); }
    return;
  }
  const r = el.viewport.getBoundingClientRect();
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  switch (k) {
    case ' ': play(1); break;
    case 'r': play(-1); break;
    case 'ArrowLeft': step(e.shiftKey ? -10 : -1); break;
    case 'ArrowRight': step(e.shiftKey ? 10 : 1); break;
    case 'ArrowDown': jumpTime(-HOUR); break;
    case 'ArrowUp': jumpTime(HOUR); break;
    case 'Home': step(-state.times.length); break;
    case 'End': step(state.times.length); break;
    case '[': changeSpeed(-1); break;
    case ']': changeSpeed(1); break;
    case 'l': setLive(!state.live); break;
    case 't': syncTimePick(); el.timePick.focus(); try { el.timePick.showPicker(); } catch { /* not supported */ } break;
    case 'c': selectCamera(visibleCameras().findIndex((c) => c.id === state.cam) + (e.shiftKey ? -1 : 1)); break;
    case 'm': cycleGroup(e.shiftKey ? -1 : 1); break;
    case ',': case '<': changeDay(-1); break;
    case '.': case '>': changeDay(1); break;
    case 'g': setMode(state.mode === 'grid' ? 'single' : 'grid'); break;
    case 'Escape':
      if (document.fullscreenElement || state.mode !== 'single') return;
      setMode('grid');
      break;
    case '+': case '=': zoomAt(r.width / 2, r.height / 2, 1.25); break;
    case '-': case '_': zoomAt(r.width / 2, r.height / 2, 0.8); break;
    case '0': resetZoom(); break;
    case 'w': panBy(0, -1); break;
    case 's': panBy(0, 1); break;
    case 'a': panBy(-1, 0); break;
    case 'd': panBy(1, 0); break;
    case 'f': toggleFullscreen(); break;
    case '?': toggleHelp(true); break;
    default:
      if (/^[1-9]$/.test(k)) { selectCamera(+k - 1); break; }
      return;
  }
  e.preventDefault();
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
  renderUsage();
  fillGroups();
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
