const CLIENT_ID = "65c6a38a5bde4f43badba732a39388f8";
const REDIRECT = "http://127.0.0.1:8888/callback";
const SCOPES = "user-read-currently-playing user-read-playback-state";
const POLL_MS = 1000;

// Spotify only accepts the exact redirect host, so bounce localhost -> 127.0.0.1
if (location.hostname === "localhost") location.replace(location.href.replace("localhost", "127.0.0.1"));

const $ = id => document.getElementById(id);
const store = {
  get: (k, d) => { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};

// ---------- settings ----------
let offset = store.get("offset", 0);          // ms added to playback position
let size = store.get("size", 1);
document.documentElement.style.setProperty("--size", size);

// ---------- colours ----------
const THEMES = {
  "Album colours": null,
  "Neon":   [300, 190, 265, 335],
  "Sunset": [15, 340, 40, 295],
  "Ocean":  [190, 225, 160, 260],
  "Candy":  [320, 275, 185, 350],
  "Lime":   [95, 170, 55, 200],
};
const themeNames = Object.keys(THEMES);
let theme = store.get("theme", themeNames[0]);
if (!themeNames.includes(theme)) theme = themeNames[0];
let albumHues = null;

function applyHues(h) {
  const r = document.documentElement.style;
  h.forEach((x, i) => r.setProperty(`--c${i + 1}`, `hsl(${x} 90% 52%)`));
  r.setProperty("--l1", `hsl(${h[0]} 100% 82%)`);
  r.setProperty("--l2", `hsl(${h[1]} 100% 82%)`);
}
function applyTheme() { applyHues(THEMES[theme] || albumHues || THEMES.Neon); }

function huesFromImage(url) {
  return new Promise(res => {
    if (!url) return res(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onerror = () => res(null);
    img.onload = () => {
      const N = 40, c = document.createElement("canvas");
      c.width = c.height = N;
      const x = c.getContext("2d");
      x.drawImage(img, 0, 0, N, N);
      const d = x.getImageData(0, 0, N, N).data;
      const bins = Array.from({ length: 24 }, () => ({ w: 0, sx: 0, sy: 0 }));
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, dl = mx - mn;
        if (dl < .08) continue;
        const s = dl / (1 - Math.abs(2 * l - 1));
        if (s < .25 || l < .12 || l > .92) continue;
        let h = mx === r ? ((g - b) / dl) % 6 : mx === g ? (b - r) / dl + 2 : (r - g) / dl + 4;
        h = (h * 60 + 360) % 360;
        const w = s * (1 - Math.abs(l - .5));
        const bin = bins[Math.floor(h / 15) % 24];
        bin.w += w; bin.sx += Math.cos(h * Math.PI / 180) * w; bin.sy += Math.sin(h * Math.PI / 180) * w;
      }
      const total = bins.reduce((a, b) => a + b.w, 0);
      const picks = [];
      for (const b of bins.slice().sort((a, b) => b.w - a.w)) {
        if (b.w < total * .04) break;
        const h = (Math.atan2(b.sy, b.sx) * 180 / Math.PI + 360) % 360;
        if (picks.every(p => Math.min(Math.abs(p - h), 360 - Math.abs(p - h)) > 35)) picks.push(h);
        if (picks.length === 4) break;
      }
      if (!picks.length) return res(null);
      while (picks.length < 4) picks.push((picks[0] + [0, 45, -45, 90][picks.length] + 360) % 360);
      res(picks.map(Math.round));
    };
    img.src = url;
  });
}

// ---------- auth (PKCE, no secret) ----------
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function login() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
  sessionStorage.setItem("verifier", verifier);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  location.href = "https://accounts.spotify.com/authorize?" + new URLSearchParams({
    client_id: CLIENT_ID, response_type: "code", redirect_uri: REDIRECT,
    code_challenge_method: "S256", code_challenge: challenge, scope: SCOPES,
  });
}

async function tokenRequest(params) {
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  if (!r.ok) throw new Error("token " + r.status);
  const j = await r.json();
  const tok = store.get("token", {});
  store.set("token", {
    access: j.access_token,
    refresh: j.refresh_token || tok.refresh,
    expires: Date.now() + (j.expires_in - 60) * 1000,
  });
}

async function accessToken() {
  const tok = store.get("token", null);
  if (!tok) return null;
  if (Date.now() > tok.expires) {
    try { await tokenRequest({ grant_type: "refresh_token", refresh_token: tok.refresh }); }
    catch { localStorage.removeItem("token"); return null; }
  }
  return store.get("token").access;
}

async function api(path) {
  const t = await accessToken();
  if (!t) throw new Error("auth");
  const r = await fetch("https://api.spotify.com/v1" + path, { headers: { Authorization: "Bearer " + t } });
  if (r.status === 401) { const tok = store.get("token"); tok.expires = 0; store.set("token", tok); }
  return r;
}

// ---------- lyrics (LRCLIB) ----------
const lyricCache = new Map();

function parseLRC(s) {
  const out = [];
  for (const raw of s.split(/\r?\n/)) {
    const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!tags.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, "").trim();
    for (const m of tags) out.push({ t: (+m[1] * 60 + +m[2]) * 1000, text });
  }
  return out.sort((a, b) => a.t - b.t);
}

const cleanTitle = n => n
  .replace(/\s*[-–]\s*(.*(remaster|version|edit|mix|live|mono|stereo|demo|acoustic).*)$/i, "")
  .replace(/\s*[(\[](feat|with|ft)\.?[^)\]]*[)\]]/gi, "").trim();

function fetchLyrics(track) {
  if (lyricCache.has(track.id)) return lyricCache.get(track.id);
  const p = (async () => {
    const dur = Math.round(track.duration_ms / 1000);
    const artist = track.artist, name = track.name;
    try {
      const r = await fetch("https://lrclib.net/api/get?" + new URLSearchParams({
        artist_name: artist, track_name: name, album_name: track.album || "", duration: dur }));
      if (r.ok) { const j = await r.json(); if (j.syncedLyrics) return parseLRC(j.syncedLyrics); }
    } catch {}
    for (const q of [name, cleanTitle(name)]) {
      try {
        const r = await fetch("https://lrclib.net/api/search?" + new URLSearchParams({ artist_name: artist, track_name: q }));
        if (!r.ok) continue;
        const hits = (await r.json()).filter(h => h.syncedLyrics && Math.abs(h.duration - dur) <= 4)
          .sort((a, b) => Math.abs(a.duration - dur) - Math.abs(b.duration - dur));
        if (hits.length) return parseLRC(hits[0].syncedLyrics);
      } catch {}
    }
    return null;
  })();
  lyricCache.set(track.id, p);
  p.then(v => { if (v === null) setTimeout(() => lyricCache.delete(track.id), 60000); });
  return p;
}

// ---------- playback state ----------
let track = null;        // {id, name, artist, album, duration_ms, image}
let playing = false;
let basePos = 0, baseTime = 0;
let lines = null;        // [{t, text}]
let els = [];
let idx = -2;

const position = () => basePos + (playing ? performance.now() - baseTime : 0);

function setTrack(t) {
  track = t; lines = null; idx = -2; clearLines();
  if (!t) return;
  fetchLyrics(t).then(l => { if (track && track.id === t.id) { lines = l; build(); } });
  huesFromImage(t.image).then(h => { if (track && track.id === t.id) { albumHues = h; applyTheme(); } });
  prefetchNext();
}

async function prefetchNext() {
  try {
    const r = await api("/me/player/queue");
    if (!r.ok) return;
    const n = (await r.json()).queue?.[0];
    if (n && n.type === "track") { const t = toTrack(n); fetchLyrics(t); if (t.image) new Image().src = t.image; }
  } catch {}
}

const toTrack = it => ({ id: it.id || it.uri, name: it.name, artist: it.artists?.[0]?.name || it.show?.name || "",
  album: it.album?.name || "", duration_ms: it.duration_ms,
  image: (it.album?.images || it.images || []).slice(-2)[0]?.url || "" });

function applyPlayback(t, measured, isPlaying, threshold) {
  const changed = !track || track.id !== t.id;
  if (changed) setTrack(t);
  if (changed || playing !== isPlaying || Math.abs(position() - measured) > threshold) {
    basePos = measured; baseTime = performance.now();
  }
  playing = isPlaying;
  document.body.classList.toggle("paused", !playing);
}

// Spotify desktop on this machine, read locally by serve.py (exact, no network lag)
async function readLocal() {
  try {
    const r = await fetch("/__player", { cache: "no-store" });
    if (!r.ok) return null;
    const j = await r.json();
    return j.ok ? j : null;
  } catch { return null; }
}

let source = "";
function setSource(s) { if (s !== source) { source = s; console.log("position source:", s); } }

async function poll() {
  const loc = await readLocal();
  if (loc) {
    setSource("local"); hideLogin();
    if (!loc.id) { if (track) setTrack(null); playing = false; }
    else applyPlayback({ id: loc.id, name: loc.title, artist: loc.artist, album: loc.album,
      duration_ms: loc.length_ms, image: loc.art }, loc.pos_ms + (Date.now() - loc.t_ms), loc.playing, 120);
    return setTimeout(poll, 400);
  }
  // fallback: Spotify Web API (works for any device, e.g. a phone)
  try {
    setSource("web");
    const t0 = performance.now();
    const r = await api("/me/player/currently-playing");
    const t1 = performance.now();
    if (r.status === 429) { return setTimeout(poll, (+r.headers.get("Retry-After") || 5) * 1000); }
    if (r.status === 204 || !r.ok) { if (track) setTrack(null); playing = false; }
    else {
      const j = await r.json();
      if (!j.item) { if (track) setTrack(null); }
      else applyPlayback(toTrack(j.item), j.progress_ms + (t1 - t0) / 2, j.is_playing, 250);
    }
  } catch (e) {
    if (e.message === "auth") { showLogin(); return setTimeout(poll, 2000); }
  }
  setTimeout(poll, POLL_MS);
}

// ---------- rendering ----------
function clearLines() { $("lines").innerHTML = ""; els = []; }

function showLogin() { $("login").classList.add("show"); $("go").onclick = login; }
function hideLogin() { $("login").classList.remove("show"); }

function build() {
  clearLines();
  if (!lines || !lines.length) return;            // no lyrics: just the colours
  if (lines[0].t > 0) lines.unshift({ t: 0, text: "" });
  const box = $("lines");
  els = lines.map(l => {
    const d = document.createElement("div");
    d.className = "line";
    if (!l.text) { d.classList.add("gap"); d.textContent = "♪"; }
    else d.textContent = l.text;
    box.appendChild(d);
    return d;
  });
  idx = -2;
  update(true);
}

function update(force) {
  if (!lines || !els.length) return;
  const pos = position() + offset;
  let i = 0;
  while (i + 1 < lines.length && lines[i + 1].t <= pos) i++;
  if (i === idx && force !== true) return;
  idx = i;
  els.forEach((el, k) => {
    const d = k - idx;
    el.classList.toggle("on", d === 0);
    el.style.opacity = d === 0 ? 1 : d === 1 ? .4 : d === 2 ? .16 : d === -1 ? .18 : 0;
  });
  const el = els[idx];
  $("lines").style.transform = `translateY(${-(el.offsetTop + el.offsetHeight / 2)}px)`;
}
function tick() { update(); requestAnimationFrame(tick); }

// ---------- controls (no on-screen text unless you press a key) ----------
let toastTimer;
function toast(msg) {
  $("toast").textContent = msg; $("toast").classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $("toast").classList.remove("show"), 1500);
}
const relayout = () => setTimeout(() => update(true), 50);
const fmtOffset = () => `${offset >= 0 ? "+" : ""}${(offset / 1000).toFixed(2)}s`;

// Tap Space the moment you hear the singer start a line: snaps the sync to that line.
const REACTION_MS = 150;
function tapSync() {
  if (!lines || !lines.length) return;
  const p = position() + offset;
  let best = null;
  for (const l of lines) if (l.text && (!best || Math.abs(l.t - p) < Math.abs(best.t - p))) best = l;
  if (!best || Math.abs(best.t - p) > 4000) return toast("Tap right when a line starts");
  offset += Math.round(best.t + REACTION_MS - p);
  store.set("offset", offset); update(true);
  toast(`Synced ${fmtOffset()}`);
}

addEventListener("keydown", e => {
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    offset += (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 500 : 100);
    store.set("offset", offset);
    toast(`Lyrics ${fmtOffset()} ${offset > 0 ? "earlier" : offset < 0 ? "later" : ""}`);
  } else if (e.key === " ") { e.preventDefault(); tapSync(); }
  else if (e.key === "0") { offset = 0; store.set("offset", 0); toast("Sync reset"); }
  else if (e.key === "+" || e.key === "=" || e.key === "-") {
    size = Math.max(.5, Math.min(2, +(size + (e.key === "-" ? -.1 : .1)).toFixed(2)));
    store.set("size", size); document.documentElement.style.setProperty("--size", size);
    toast(`Text ${Math.round(size * 100)}%`); relayout();
  } else if (e.key === "c" || e.key === "C") {
    theme = themeNames[(themeNames.indexOf(theme) + 1) % themeNames.length];
    store.set("theme", theme); applyTheme(); toast(theme);
  } else if (e.key === "f" || e.key === "F") {
    document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  } else if (e.key === "l" || e.key === "L") {
    localStorage.removeItem("token"); location.reload();
  }
});
addEventListener("resize", relayout);

let idleTimer;
addEventListener("mousemove", () => {
  document.body.classList.remove("idle");
  clearTimeout(idleTimer); idleTimer = setTimeout(() => document.body.classList.add("idle"), 2000);
});
idleTimer = setTimeout(() => document.body.classList.add("idle"), 2000);

// ---------- live reload ----------
// style.css changes are swapped in place; app.js / index.html changes reload the page
// with the current song, lyrics and position carried over, so the screen never blanks.
const LIVE_KEY = "liveState";

function saveState() {
  sessionStorage.setItem(LIVE_KEY, JSON.stringify({ at: Date.now(), track, lines, playing, pos: position(), albumHues }));
}

function restoreState() {
  const s = JSON.parse(sessionStorage.getItem(LIVE_KEY) || "null");
  sessionStorage.removeItem(LIVE_KEY);
  if (!s || Date.now() - s.at > 15000) return false;
  track = s.track; playing = s.playing; albumHues = s.albumHues; applyTheme();
  basePos = s.pos + (s.playing ? Date.now() - s.at : 0); baseTime = performance.now();
  document.body.classList.toggle("paused", !playing);
  if (track && s.lines) { lyricCache.set(track.id, Promise.resolve(s.lines)); lines = s.lines; build(); }
  return true;
}

// keep the background blobs where they were across reloads (animation phase from the wall clock)
function syncBlobs() {
  const t = Date.now() / 1000;
  document.querySelectorAll(".blob").forEach(b => {
    const dur = parseFloat(getComputedStyle(b).animationDuration) || 1;
    b.style.animationDelay = `-${(t % (dur * 2)).toFixed(3)}s`;
  });
}

function swapCss(v) {
  const old = $("css");
  const link = document.createElement("link");
  link.rel = "stylesheet"; link.href = "style.css?v=" + v;
  link.onload = () => { old.remove(); link.id = "css"; syncBlobs(); relayout(); };
  old.after(link);
}

async function codeIsValid() {
  try { new Function(await (await fetch("app.js", { cache: "no-store" })).text()); return true; }
  catch (e) { console.warn("live reload skipped, app.js has an error:", e); return false; }
}

let versions = null;
async function watchFiles() {
  try {
    const v = await (await fetch("/__version", { cache: "no-store" })).json();
    if (versions) {
      if (v.css !== versions.css) swapCss(v.css);
      if ((v.js !== versions.js || v.html !== versions.html) && await codeIsValid()) {
        saveState(); location.reload(); return;
      }
    }
    versions = v;
  } catch {}
  setTimeout(watchFiles, 1000);
}

const settle = () => requestAnimationFrame(() => requestAnimationFrame(() =>
  document.documentElement.classList.remove("instant")));

// ---------- start ----------
(async () => {
  applyTheme();
  syncBlobs();
  watchFiles();
  const restored = restoreState();
  const q = new URLSearchParams(location.search);

  // Demo mode for testing the look without Spotify: ?demo=Artist|Track|seconds[&at=sec][&img=url]
  if (q.get("demo")) {
    if (!restored) {
      const [artist, name, secs] = q.get("demo").split("|");
      setTrack({ id: "demo", name, artist, album: "", duration_ms: (+secs || 200) * 1000, image: q.get("img") || "" });
      playing = true; basePos = +(q.get("at") || 0) * 1000; baseTime = performance.now();
    }
    settle();
    return requestAnimationFrame(tick);
  }

  if (q.get("code")) {
    try {
      await tokenRequest({ grant_type: "authorization_code", code: q.get("code"), redirect_uri: REDIRECT,
        code_verifier: sessionStorage.getItem("verifier") });
    } catch {}
    history.replaceState(null, "", "/");
  }
  settle();
  requestAnimationFrame(tick);
  poll();
})();
