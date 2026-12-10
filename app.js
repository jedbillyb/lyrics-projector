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
let beatLead = store.get("beatLead", 80);     // ms: draw beats this early (the TV shows pictures late)
let beatOn = store.get("beatOn", true);
let partyLook = store.get("partyLook", true);   // gold italic lyrics on every song (G)
let cornersOn = store.get("cornersOn", false);  // corner lights chasing the beat on every song (K)
let letterLead = store.get("letterLead", 200); // ms: YMCA letters start this early, so each slam lands as it's sung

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

let curHues = [300, 190, 265, 335];
function applyHues(h) {
  curHues = h;
  const r = document.documentElement.style;
  h.forEach((x, i) => r.setProperty(`--c${i + 1}`, `hsl(${x} 90% 52%)`));
  r.setProperty("--l1", `hsl(${h[0]} 100% 82%)`);
  r.setProperty("--l2", `hsl(${h[1]} 100% 82%)`);
}
const FUNK = [42, 330, 15, 300];                  // Uptown Funk: gold, pink, orange, magenta
function applyTheme() { applyHues(ymcaSong ? rainbowHues() : funkSong ? FUNK : THEMES[theme] || (albumHues && cleanHues(albumHues)) || THEMES.Neon); }

// Colours far apart on the wheel blend murky where the blobs overlap (red + green = brown, yellow + blue =
// olive), so album colours keep the main colour and only neighbours of it within 75°, never green.
// Anything else is swapped for a neighbour of the main colour.
const isGreen = h => h >= 60 && h < 170;
const hueDist = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
function cleanHues(picks) {
  let d = picks[0];
  if (isGreen(d)) d = d < 110 ? 48 : 180;
  const out = [d];
  const ok = h => !isGreen(h) && hueDist(h, d) <= 75 && out.every(p => hueDist(p, h) >= 25);
  const near = [-40, 40, -70, 70, -20, 20, -55, 55].map(a => (d + a + 360) % 360);
  for (const h of picks.slice(1)) {
    const c = [h, ...near].find(ok);
    if (c != null) out.push(c);
  }
  while (out.length < 4) out.push(near.find(ok) ?? near.find(h => !isGreen(h) && !out.includes(h)) ?? d);
  return out;
}
function huesFromImage(url) {
  return new Promise(res => {
    if (!url) return res(null);
    const img = new Image();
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
    img.src = "/__art?u=" + encodeURIComponent(url.replace("ab67616d0000b273", "ab67616d00001e02"));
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

// ---------- lyrics (from serve.py: LRCLIB, cached on disk, plus learned word timings) ----------
const lyricCache = new Map();
const LEAD_MS = 200;      // a line with word timing becomes current this long before its first word

function fetchLyrics(t, fresh) {
  if (fresh) lyricCache.delete(t.id);
  if (lyricCache.has(t.id)) return lyricCache.get(t.id);
  const p = fetch("/__lyrics?" + new URLSearchParams({ id: t.id, title: t.name, artist: t.artist,
    album: t.album || "", dur: Math.round(t.duration_ms / 1000) }), { cache: "no-store" })
    .then(r => r.ok ? r.json() : null).catch(() => null);
  lyricCache.set(t.id, p);
  p.then(d => { if (!d || !d.lines) setTimeout(() => { if (lyricCache.get(t.id) === p) lyricCache.delete(t.id); }, 30000); });
  return p;
}

// ---------- beat (from listen.py: a live beat grid, or the song's saved beat map) ----------
let beatLive = null;     // {id, ref, period, conf, kick, level}: song ms, extrapolated here
let beatMap = null;      // {id, beats: [ms], s: [0-9], lvl: [0-99 per 100 ms], cov: [[ms, ms]]}
let beatMapRev = null;

async function loadBeatMap(id, rev) {
  beatMapRev = rev;
  if (!rev) return;
  try {
    const r = await fetch("/__beats?" + new URLSearchParams({ id }), { cache: "no-store" });
    const d = r.ok ? await r.json() : null;
    if (track && track.id === id) beatMap = d ? { ...d, id } : null;
  } catch {}
}

// the most recent beat at song time t: {t, s (strength 0..1), period}, and how loud this part is (0..1)
function beatAt(t) {
  const m = beatMap;
  if (m && track && m.id === track.id && m.cov.some(([a, b]) => t >= a && t <= b)) {
    const b = m.beats;
    let lo = 0, hi = b.length - 1, k = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (b[mid] <= t) { k = mid; lo = mid + 1; } else hi = mid - 1; }
    const lv = m.lvl[Math.floor(t / 100)];
    return { t: k < 0 ? null : b[k], s: k < 0 ? 0 : m.s[k] / 9,
      period: k > 0 ? b[k] - b[k - 1] : 500, level: lv >= 0 ? lv / 99 : null };
  }
  const v = beatLive;
  if (v && track && v.id === track.id && v.period > 200) {
    const dt = ((t - v.ref) % v.period + v.period) % v.period;
    const sure = Math.min(1, Math.max(0, (v.conf - .3) / .4));
    return { t: t - dt, s: sure * v.kick, period: v.period, level: v.level };
  }
  return { t: null, s: 0, period: 500, level: null };
}

// Each beat swells in and eases out. A beat's strength is fixed when it starts, and the same
// beat can't start twice, so grid updates between beats never make the screen flicker.
const RISE = 90, FALL = 300;
let beatCur = { t: -1e9, s: 0 }, beatPrev = { t: -1e9, s: 0 };
const smooth = x => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
const swell = (b, t) => { const dt = t - b.t; return b.s * (dt < -RISE ? 0 : dt < 0 ? smooth(1 + dt / RISE) : Math.exp(-dt / FALL)); };
function pulseAt(t) {
  const b = beatAt(t + RISE);                  // look ahead: the swell starts just before the beat
  if (t < beatCur.t - 2000) beatCur = beatPrev = { t: -1e9, s: 0 };          // jumped back
  if (b.t != null && b.t > beatCur.t + b.period * .5) { beatPrev = beatCur; beatCur = { t: b.t, s: b.s }; }
  return { pulse: Math.max(swell(beatCur, t), swell(beatPrev, t)), level: b.level };
}

// ---------- playback state ----------
let track = null;        // {id, name, artist, album, duration_ms, image}
let playing = false;
let basePos = 0, baseTime = 0;
let lyr = null;          // what /__lyrics returned for this song: {lines, shift, rev}
let lines = null;        // display lines: [{t, text, w?, start, intro?}]
let els = [];
let idx = -2;
let refreshing = false;

const position = () => basePos + (playing ? performance.now() - baseTime : 0);

function setTrack(t) {
  track = t; lyr = null; lines = null; idx = -2; clearLines();
  setYmcaSong(t);
  beatMap = null; beatMapRev = null;
  if (!t) return;
  fetchLyrics(t).then(d => { if (track && track.id === t.id) applyLyrics(d); });
  huesFromImage(t.image).then(h => { if (track && track.id === t.id) { albumHues = h; applyTheme(); } });
  prefetchNext();
}

// syllables in a word (rough English rule: vowel groups, silent final e)
const syllables = w => Math.max(1, (w.toLowerCase().replace(/[^a-z]/g, "").replace(/(?<=..)e$/, "")
  .match(/[aeiouy]+/g) || []).length);

// Lines not learned yet still fill word by word: spread the words over the time the line is
// sung, at this song's own singing speed (measured from lines already learned; ~4.8/s until then).
// Real timing replaces the estimate as soon as the line has been heard.
function estimateWords(out, shift) {
  const rates = [];
  for (const l of out) {
    if (!l.w || l.r || l.e || !l.text) continue;
    const ws = l.text.trim().split(/\s+/);
    if (ws.length < 2 || l.w.length !== ws.length) continue;
    const before = ws.slice(0, -1).reduce((n, w) => n + syllables(w), 0);
    const span = l.w[l.w.length - 1][0] - l.w[0][0];
    if (span > 0) rates.push(span / before);
  }
  rates.sort((a, b) => a - b);
  const rate = rates.length >= 3 ? rates[rates.length >> 1] : 210;          // ms per syllable
  for (let i = 0; i < out.length; i++) {
    const l = out[i];
    if (l.w || l.intro || !l.text) continue;
    const syl = l.text.trim().split(/\s+/).map(syllables);
    const total = syl.reduce((a, b) => a + b, 0);
    const start = l.t + shift;
    const next = out[i + 1];
    const nextStart = next ? (next.w ? next.w[0][0] : next.t + shift) : start + total * rate + 500;
    const sung = Math.max(250, Math.min((nextStart - start) * 0.92, total * rate));
    let acc = 0;
    l.w = syl.map(n => { const a = start + sung * acc / total; acc += n; return [Math.round(a), Math.round(start + sung * acc / total)]; });
    l.e = 1;
  }
}

// display lines: an intro line, word timing (learned or estimated), and when each line becomes current
function derive(d) {
  if (!d || !d.lines || !d.lines.length) return null;
  const out = d.lines.map(l => ({ ...l }));
  estimateWords(out, d.shift ?? 0);
  if (out[0].t > 0) out.unshift({ t: 0, text: "", intro: true });
  // choruses: lines sung more than once, next to another repeated line
  const norm = s => s.toLowerCase().replace(/\([^)]*\)/g, "").replace(/[^a-z0-9' ]/g, "").replace(/\s+/g, " ").trim();
  const seen = new Map();
  for (const l of out) if (l.text) { const k = norm(l.text); if (k) seen.set(k, (seen.get(k) || 0) + 1); }
  const rep = l => !!l && !!l.text && seen.get(norm(l.text)) > 1;
  out.forEach((l, i) => { l.chorus = rep(l) && (rep(out[i - 1]) || rep(out[i + 1])); });
  // where "Y.M.C.A." is sung: [start, end] of that word
  for (const l of out) {
    if (!l.text || !l.w) continue;
    const k = l.text.trim().split(/\s+/).findIndex(w => w.replace(/[^a-z]/gi, "").toLowerCase() === "ymca");
    if (k >= 0 && l.w[k]) { l.ymca = l.w[k]; if (l.sub?.[k]?.length === 4) l.ymcaL = l.sub[k].map(x => x[0]); }
  }
  // lines not heard letter by letter yet: sung like the ones that have been (Y held, then M-C-A quick)
  const pats = out.filter(l => l.ymcaL).map(l => l.ymcaL.map(t => t - l.ymcaL[0]));
  if (pats.length) {
    const med = xs => xs.slice().sort((a, b) => a - b)[xs.length >> 1];
    const pat = [0, 1, 2, 3].map(i => med(pats.map(p => p[i])));
    for (const l of out) if (l.ymca && !l.ymcaL) l.ymcaL = pat.map(o => l.ymca[0] + o);
  }
  // The aligner starts Y right after "the", but there's a short rest before the long "Y" is sung
  // (measured on a recording: ~0.33 s). Y is held about 1.1 s before M, so start it there.
  for (const l of out) if (l.ymcaL) l.ymcaL = [Math.max(l.ymcaL[0], l.ymcaL[1] - 1100), ...l.ymcaL.slice(1)];
  let nxt = null;                                  // index of the next line that has words
  for (let i = out.length - 1; i >= 0; i--) { out[i].next = nxt; if (out[i].text) nxt = i; }
  let prev = -Infinity;
  for (const l of out) {
    // learned words: just before the first one; otherwise the lyric file's time corrected by
    // the measured audio delay (once known)
    l.start = l.intro ? 0 : l.w ? l.w[0][0] - LEAD_MS : l.t + (d.shift != null ? d.shift - LEAD_MS : 0);
    if (l.start <= prev) l.start = prev + 1;
    prev = l.start;
  }
  return out;
}

function applyLyrics(d) { lyr = d; lines = derive(d); build(); }

// new word timings arrived for this song: update the lines in place (no rebuild, no flicker)
async function refreshWords() {
  if (refreshing || !track) return;
  refreshing = true;
  const id = track.id;
  const d = await fetchLyrics(track, true);
  refreshing = false;
  if (!track || track.id !== id || !d) return;
  const next = derive(d);
  if (!next || !lines || next.length !== lines.length) return applyLyrics(d);
  lyr = d;
  next.forEach((l, i) => {
    const changed = JSON.stringify(l.w) !== JSON.stringify(lines[i].w);
    lines[i] = l;
    if (changed) renderLine(els[i], l);
  });
  update(true);
}

async function prefetchNext() {
  try {
    const r = await api("/me/player/queue");
    if (!r.ok) return;
    const n = (await r.json()).queue?.[0];
    if (n && n.type === "track") fetchLyrics(toTrack(n));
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
    else {
      applyPlayback({ id: loc.id, name: loc.title, artist: loc.artist, album: loc.album,
        duration_ms: loc.length_ms, image: loc.art }, loc.pos_ms + (Date.now() - loc.t_ms), loc.playing, 60);
      if (lyr && loc.words_rev && loc.words_rev !== lyr.rev) refreshWords();
      beatLive = loc.beat || null;
      if ((loc.beats_rev || 0) !== beatMapRev) loadBeatMap(loc.id, loc.beats_rev || 0);
    }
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

// school disco: swear words become stars ("****")
const SWEAR = /^(?:\w*f+u*c+k+\w*|m[ou]th[ae]r?f\w*|\w*sh[i1]t+\w*|bitch\w*|cunts?|dick(?:s|head\w*)?|cock(?:s|sucker\w*)?|puss(?:y|ies)|ass(?:es|hole\w*)?|(?:bad|dumb|jack|smart)ass\w*|nigg\w*|whores?|sluts?|bastards?|(?:god)?damn\w*|hoes?|twats?|wankers?|pricks?|piss\w*|porn\w*)$/i;
// whole tokens, so "motherf-", "fu-fu-fuck" and "F*CK" are caught too
const clean = s => s.replace(/[A-Za-z'’*]+(?:-+[A-Za-z'’*]*)*/g, w => SWEAR.test(w.replace(/['’*-]/g, "")) ? w.replace(/[A-Za-z]/g, "*") : w);

// a line with learned word timing gets one span per word, for the karaoke wipe
function renderLine(el, l) {
  el.textContent = "";
  el.spans = null;
  el.classList.toggle("gap", !l.text);
  el.classList.toggle("chorus", !!l.chorus);
  if (!l.text) { el.textContent = "♪"; return; }
  const words = l.text.trim().split(/\s+/);
  if (!l.w || l.w.length !== words.length) { el.textContent = clean(l.text); return; }
  el.spans = words.map((word, k) => {
    if (k) el.append(" ");
    const s = document.createElement("span");
    s.className = "w"; s.textContent = clean(word); s.p = -1;
    el.append(s);
    return s;
  });
}

function build() {
  clearLines();
  if (!lines) return;                              // no lyrics: just the colours
  const box = $("lines");
  els = lines.map(l => {
    const d = document.createElement("div");
    d.className = "line";
    renderLine(d, l);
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
  while (i + 1 < lines.length && lines[i + 1].start <= pos) i++;
  if (i !== idx || force === true) {
    idx = i;
    els.forEach((el, k) => {
      const d = k - idx;
      el.classList.toggle("on", d === 0);
      el.style.opacity = d === 0 ? 1 : d === 1 ? .4 : d === 2 ? .16 : d === -1 ? .18 : 0;
    });
    const el = els[idx];
    $("lines").style.transform = `translateY(${-(el.offsetTop + el.offsetHeight / 2)}px)`;
  }
  paintWords(pos);
}

// instrumental parts (intro, solos, outro, songs without lyrics): lyrics step aside for a big note.
// Only for a real break (at least 3 s of it), and back 3 s before the next line.
let inBreak = false;
function updateBreak(pos) {
  let brk = false;
  if (track && lyr && !lines) brk = true;
  else if (track && lines && lines[idx]) {
    const l = lines[idx];
    const next = l.next != null ? lines[l.next].start : track.duration_ms;
    const done = !l.text ? -Infinity : l.w ? l.w[l.w.length - 1][1] : l.start + 2500;
    brk = pos - done > 1500 && next - pos > (inBreak ? 3000 : 6000);
  }
  if (brk !== inBreak) { inBreak = brk; document.body.classList.toggle("brk", brk); }
}

// the colours swell and brighten on every beat, and glow brighter with the song's energy (and in choruses)
let level = .5, chorusAmt = 0, lastPaint = 0;
function paintBeat(pos) {
  const now = performance.now(), dt = Math.min(100, now - lastPaint);
  lastPaint = now;
  const b = beatOn && playing && track ? pulseAt(pos + beatLead) : { pulse: 0, level: null };
  level += ((b.level ?? .5) - level) * (1 - Math.exp(-dt / 500));
  const chorus = !!(lines && lines[idx] && lines[idx].chorus && !inBreak);
  chorusAmt += ((chorus ? 1 : 0) - chorusAmt) * (1 - Math.exp(-dt / 400));
  const p = Math.max(b.pulse * (.45 + .55 * level), .9 * swell({ t: slamT, s: 1 }, pos));
  $("bg").style.transform = `scale(${(1 + .03 * p).toFixed(4)})`;
  $("bg").style.setProperty("--pump", p.toFixed(3));
  $("shade").style.opacity = Math.max(.35, 1 - .35 * level - .2 * chorusAmt - .3 * p).toFixed(3);
  $("note").style.transform = `translate(-50%, -50%) scale(${(1 + .18 * p).toFixed(4)})`;
  if (ymcaOn) $("ymca").style.transform = `scale(${(1 + .04 * p).toFixed(4)})`;
}

// fill each word of the current line from its start to its end; each word lifts gently as it's sung
const lift = dt => dt < 0 ? 0 : dt < 180 ? 1 - (1 - dt / 180) ** 3 : 1 - smooth((dt - 180) / 520);
let liftEl = null;
function paintWords(pos) {
  const l = lines[idx], el = els[idx];
  if (liftEl && liftEl !== el) { liftEl.spans?.forEach(s => { s.style.transform = ""; s.y = 0; }); liftEl = null; }
  if (!l || !el || !el.spans) return;
  liftEl = el;
  el.spans.forEach((s, k) => {
    const [a, b] = l.w[k];
    const dur = Math.min(Math.max(b - a, 1), 1800);
    const p = Math.round(Math.min(Math.max((pos - a) / dur, 0), 1) * 200) / 200;
    if (p !== s.p) { s.p = p; s.style.setProperty("--p", p); }
    const y = Math.round(lift(pos - a) * 1000) / 1000;
    if (y !== s.y) { s.y = y; s.style.transform = y ? `translateY(${(-.06 * y).toFixed(4)}em)` : ""; }
  });
}
// paused (or nothing playing) for a few seconds: the lyrics give way to a big title, the sparkles stay
// bright and a firework goes up now and then
let restSince = 0, restOn = false, restFw = 0, playedHere = false;   // a page opened while paused rests at once
function paintRest() {
  const now = performance.now(), idleNow = !track || !playing;
  if (!idleNow) { restSince = 0; playedHere = true; } else if (!restSince) restSince = playedHere ? now : now - 2500;
  const on = idleNow && now - restSince > 2500 && !ymcaTest;
  if (on !== restOn) {
    restOn = on; document.body.classList.toggle("rest", on);
    const t = $("rest").querySelector(".rt");
    if (on && !t.querySelector("span")) t.innerHTML = [...t.textContent].map((c, i) => `<span style="--i:${i}">${c === " " ? "&nbsp;" : c}</span>`).join("");
  }
  if (restOn && now - restFw > 7000) { restFw = now; launch(2, FLIGHT); }
}
function tick() {
  update();
  paintRest();
  const pos = position() + offset;
  updateBreak(pos);
  paintYmca(pos);
  paintBeat(pos);
  paintParty(pos);
  paintSparkles();
  logFps();
  requestAnimationFrame(tick);
}

// ---------- YMCA: giant letters, rainbow colours, confetti at the end ----------
const RAINBOW = [355, 48, 135, 212];             // letter colours
// The background slowly sweeps from cyan and blue through purple and pink to red and orange and back,
// its four colours always close neighbours, so they blend bright and never pass through green or brown.
function rainbowHues() {
  const base = 180 + 130 * (.5 - .5 * Math.cos(Date.now() / 60000 * 2 * Math.PI));
  return [0, 30, 60, 90].map(o => Math.round(base + o) % 360);
}
let lastHues = 0;
let funkSong = false;
const lookOn = () => !ymcaSong && (funkSong || partyLook);
const cornersNow = () => !ymcaSong && (funkSong || cornersOn);
const setLook = () => { document.body.classList.toggle("funk-look", lookOn()); document.body.classList.toggle("corners-on", cornersNow()); };
let ymcaSong = false, ymcaEls = [], ymcaOn = false, ymcaKey = null, slamT = -1e9, finaleAt = Infinity;
setLook();

function setYmcaSong(t) {
  const on = !!t && /^y\W*m\W*c\W*a\b/i.test((t.name || "").trim());
  document.body.classList.toggle("ymca-song", on);
  const funk = !!t && /^uptown funk/i.test((t.name || "").trim());
  document.body.classList.toggle("funk-song", funk);
  if (funk !== funkSong) { funkSong = funk; applyTheme(); }
  if (on !== ymcaSong) { ymcaSong = on; applyTheme(); }
  setLook();
  if (on) makeYmcaEls();
}
function makeYmcaEls() {
  if (!ymcaEls.length) {
    ymcaEls = [..."YMCA"].map((ch, i) => {
      const d = document.createElement("div");
      d.className = "yl";
      d.style.setProperty("--k", `hsl(${RAINBOW[i]} 95% 55%)`);
      d.innerHTML = `<b>${ch}</b>`;
      $("ymca").append(d);
      return d;
    });
  }
}

// Test without playing YMCA: "y" runs one Y.M.C.A. over the current song (Y held, then M-C-A on
// the beat, like the real thing); Shift+Y runs the finale. Afterwards it shows the frame rate.
let ymcaTest = null, fpsLog = null;
function testYmca(finale) {
  makeYmcaEls();
  const now = performance.now(), g = beatAt(position() + offset);
  const per = g.period >= 330 && g.period <= 650 ? g.period : 470;
  const ts = [.7, 3, 3.67, 4.33].map(n => now + 600 + n * per);
  ymcaTest = { ts, end: ts[3] + 450, finale, id: now };
  fpsLog = { until: ymcaTest.end + (finale ? 8000 : 1500), d: [], last: now };
  toast(finale ? "Testing YMCA finale" : "Testing Y.M.C.A.");
}
function logFps() {
  if (!fpsLog) return;
  const now = performance.now();
  fpsLog.d.push(now - fpsLog.last); fpsLog.last = now;
  if (now < fpsLog.until) return;
  const d = fpsLog.d.slice(1), avg = 1000 * d.length / d.reduce((a, b) => a + b, 0);
  const slow = d.filter(x => x > 25).length, worst = Math.max(...d);
  toast(`${Math.round(avg)} fps, ${slow} slow frames, worst ${Math.round(worst)} ms`);
  setTimeout(() => toast(`${Math.round(avg)} fps, ${slow} slow frames, worst ${Math.round(worst)} ms`), 1400);
  fpsLog = null;
}

// Each letter as it's sung: the listener times Y, M, C and A one by one from the audio (lines not
// heard that way yet copy the ones that were). Before any: the song's usual pattern, Y held for
// 3 beats then M, C, A two thirds of a beat apart, from the beat nearest where "Y.M.C.A." starts.
function ymcaTimes(l) {
  const [a, b] = l.ymca, g = beatAt(a);
  let ts;
  if (l.ymcaL) ts = l.ymcaL;
  else if (g.t != null && g.period >= 330 && g.period <= 650 && b - a > g.period * 2) {
    let y = a - g.t > g.period / 2 ? g.t + g.period : g.t;
    ts = [.7, 3, 3.67, 4.33].map(n => y + n * g.period);
  } else {
    ts = [330, 1400, 1720, 2040].map(o => a + o);
  }
  return { ts, end: Math.max(b - 350, ts[3] + 450) };
}

function paintYmca(pos) {
  let cur = null;
  if (ymcaSong && performance.now() - lastHues > 400) { lastHues = performance.now(); applyTheme(); }
  if (ymcaSong && lines && track) {
    finaleAt = Infinity;                          // the last Y.M.C.A. of the song (lyric files run past the end)
    for (let k = lines.length - 1; k >= 0; k--) {
      const l = lines[k];
      if (l.ymca && l.ymca[0] < track.duration_ms - 500) { finaleAt = ymcaTimes(l).ts[3]; break; }
    }
    for (const k of [idx, idx - 1]) {
      const l = lines[k];
      if (!l || !l.ymca || l.ymca[0] > track.duration_ms - 500) continue;
      const y = ymcaTimes(l);
      if (pos >= y.ts[0] - letterLead - 300 && pos < y.end) { cur = { ...y, k }; break; }
    }
  }
  const songPos = pos;
  if (ymcaTest) {                                 // a test runs on its own clock, whatever's playing
    pos = performance.now();
    if (pos < ymcaTest.end) cur = { ...ymcaTest, k: "test" + ymcaTest.id };
    else { if (ymcaTest.finale) rainUntil = pos + 8000, bigBurst(); ymcaTest = null; }
  }
  if (cur && cur.k !== ymcaKey) { ymcaKey = cur.k; ymcaEls.forEach(e => { e.classList.remove("hit"); e.fw = false; }); }
  if (!!cur !== ymcaOn) { ymcaOn = !!cur; document.body.classList.toggle("ymca-on", ymcaOn); }
  if (!cur) return;
  ymcaEls.forEach((e, i) => {                     // a firework for each letter, bursting as it lands
    const land = cur.ts[i] - letterLead + 160;
    if (!e.fw && pos >= land - FLIGHT && pos < land) { e.fw = true; launch(i === 3 ? 3 : 2, land - pos); }
  });
  ymcaEls.forEach((e, i) => {
    const at = cur.ts[i] - letterLead;
    if (pos >= at && !e.classList.contains("hit")) {
      e.classList.add("hit");
      if (pos - at < 300) { slamT = at + 160 - pos + songPos; if (i === 3) burst(); }   // the slam lands 160 ms in
    }
  });
}

// ---------- party effects (open-source libraries in vendor/) ----------
// canvas-confetti (github.com/catdad/canvas-confetti): corner cannons on every "A" of Y.M.C.A. and at
// the start of each chorus in other songs; from YMCA's last "Y.M.C.A." it keeps firing until the end.
// fireworks-js (github.com/crashmax-dev/fireworks-js): three rockets as each chorus starts.
const CONF = ["#ff3b4e", "#ffd21f", "#2ee66b", "#2b9bff", "#c04bff", "#ffffff", "#ff8a1f"];
const shoot = window.confetti ? confetti.create($("confetti"), { resize: true, useWorker: true }) : () => {};
let fw = null;
function fireworks() {
  if (!fw && window.Fireworks) fw = new Fireworks.Fireworks($("fw"), {
    intensity: .01, explosion: 10, particles: 180, opacity: .5,
    rocketsPoint: { min: 15, max: 85 }, boundaries: { x: 50, y: 50, width: innerWidth, height: innerHeight * .55 },
    lineWidth: { explosion: { min: 3, max: 6 }, trace: { min: 2, max: 4 } }, brightness: { min: 70, max: 95 },
    decay: { min: .01, max: .018 }, sound: { enabled: false } });
  return fw;
}
function burst(n = 160) {
  const o = { particleCount: n, spread: 70, startVelocity: 70, ticks: 300, colors: CONF, scalar: 1.5 };
  shoot({ ...o, angle: 60, origin: { x: 0, y: 1 } });
  shoot({ ...o, angle: 120, origin: { x: 1, y: 1 } });
}
function bigBurst() {                              // canvas-confetti's "realistic" preset
  const f = (r, o) => shoot({ origin: { y: .7 }, colors: CONF, scalar: 1.5, ...o, particleCount: Math.floor(600 * r) });
  f(.25, { spread: 26, startVelocity: 55 }); f(.2, { spread: 60 });
  f(.35, { spread: 100, decay: .91, scalar: .9 }); f(.1, { spread: 120, startVelocity: 25, decay: .92, scalar: 1.3 });
  f(.1, { spread: 120, startVelocity: 45 });
}
// mirror ball: soft specks of light sweep slowly across the background and twinkle,
// faint in verses and bright in choruses
const SPOT = (() => {                              // one speck, drawn once, stamped many times
  const c = document.createElement("canvas"); c.width = c.height = 64;
  const x = c.getContext("2d"), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(.25, "rgba(255,255,255,.55)"); g.addColorStop(1, "rgba(255,255,255,0)");
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  x.fillStyle = "rgba(255,255,255,.7)"; x.fillRect(30, 4, 4, 56); x.fillRect(4, 30, 56, 4);
  return c;
})();
const specks = Array.from({ length: 38 }, () => ({ u: Math.random(), y: Math.random(), z: .5 + Math.random(), ph: Math.random() * 6.3 }));
let lastSpark = 0;
function paintSparkles() {
  const now = performance.now(), dt = Math.min(.05, (now - lastSpark) / 1000);
  lastSpark = now;
  const c = $("fxb"), W = innerWidth, H = innerHeight, s = H / 720;
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const x = c.getContext("2d");
  x.clearRect(0, 0, W, H);
  x.globalCompositeOperation = "lighter";
  const glow = restOn ? .7 : funkSong && playing ? Math.max(.5, .18 + .62 * chorusAmt) : (.18 + .62 * chorusAmt) * (playing && track ? 1 : .4);
  for (const p of specks) {
    p.u = (p.u + dt * .018 * p.z) % 1.1; p.ph += dt * (1.5 + p.z);
    const a = glow * (.35 + .65 * Math.abs(Math.sin(p.ph)));
    if (a < .02) continue;
    const r = (7 + 9 * p.z) * s * (1 + .5 * Math.abs(Math.sin(p.ph * .5)));
    x.globalAlpha = Math.min(1, a);
    x.drawImage(SPOT, (p.u - .05) * W - r, p.y * H - r, r * 2, r * 2);
  }
  x.globalAlpha = 1;
}

let chorusBlock = -1, rainUntil = 0, lastRain = 0;
// fireworks-js moves a rocket one step per frame (60 a second), speeding up by `acceleration` each
// step. Give a new rocket the starting speed that gets it to its burst point in `ms`.
const FLIGHT = 500;
// fireworks-js throws (every frame, freezing every rocket) on a hue outside 0-360, so keep the range inside it
const hueRange = (h, d) => { h = ((h % 360) + 360) % 360; return { min: Math.max(0, h - d), max: Math.min(360, h + d) }; };
function launch(n, ms) {
  const f = fireworks();
  if (!f) return;
  const frames = Math.max(8, Math.round(ms / (1000 / 60)));
  for (let i = 0; i < n; i++) {
    const h = curHues[Math.random() * curHues.length | 0];
    f.updateOptions({ hue: hueRange(h, 20) }); f.launch(1);
    const r = f.traces[f.traces.length - 1];
    if (r && r.acceleration > 1) { const a = r.acceleration; r.speed = r.totalDistance * (a - 1) / (a * (a ** frames - 1)); }
  }
}
function celebrate(l) {                            // a chorus starts
  const g = beatAt(l.start), per = g.period >= 330 && g.period <= 650 ? g.period : 470;
  const f = fireworks();
  if (f) {
    f.updateOptions({ hue: hueRange(curHues[0], 25) });
    [0, 1, 2, 3].forEach(i => setTimeout(() => { f.updateOptions({ hue: hueRange(curHues[i], 20) }); f.launch(2); }, i * per));
  }
  if (!ymcaSong) burst(110);
}
// Uptown Funk: the four corner lights take turns on the beat, clockwise; on every "just watch" they all
// flash with fireworks and gold confetti, and "Hey, hey, hey, oh!" gets a gold burst
const GOLD = ["#ffd84d", "#ffb800", "#fff3b0", "#ff4fb0", "#ffffff", "#ff8a1f"];
const cornerEls = [...document.querySelectorAll("#corners i")], cornerAmp = [0, 0, 0, 0];
let cornerBeat = -1e9, cornerIdx = 0, lastCorner = 0, funkHit = -1;
function goldBurst(n = 140) {
  const o = { particleCount: n, spread: 75, startVelocity: 72, ticks: 300, colors: GOLD, scalar: 1.5 };
  shoot({ ...o, angle: 60, origin: { x: 0, y: 1 } });
  shoot({ ...o, angle: 120, origin: { x: 1, y: 1 } });
}
function paintFunk(pos) {
  const now = performance.now(), dt = Math.min(100, now - lastCorner);
  lastCorner = now;
  if (!cornersNow()) return;
  for (let i = 0; i < 4; i++) cornerAmp[i] *= Math.exp(-dt / 320);
  const b = beatAt(pos + beatLead);
  if (beatOn && playing && b.t != null && b.t > cornerBeat + b.period * .5) {
    cornerBeat = b.t; cornerIdx = (cornerIdx + 1) % 4; cornerAmp[cornerIdx] = 1;
  }
  const l = lines && lines[idx];
  if (funkSong && playing && l && l.text && idx !== funkHit) {
    const words = l.text.trim().split(/\s+/);
    if (/just watch/i.test(l.text)) {
      funkHit = idx;
      const k = words.findIndex(w => /^watch/i.test(w));
      const at = l.w && l.w[k] ? l.w[k][0] : l.start + 1300, ms = Math.max(0, at - pos);
      launch(2, Math.max(200, ms)); launch(2, Math.max(200, ms));
      setTimeout(() => { goldBurst(); cornerAmp.fill(1); }, ms);
    } else if (/^hey, hey, hey/i.test(l.text)) { funkHit = idx; goldBurst(90); cornerAmp.fill(1); }
  }
  cornerEls.forEach((e, i) => e.style.setProperty("--a", cornerAmp[i].toFixed(3)));
}
function paintParty(pos) {
  const now = performance.now();
  paintFunk(pos);
  if (playing && track && lines && lines[idx] && lines[idx].chorus && !inBreak) {
    let b = idx; while (b > 0 && lines[b - 1].chorus) b--;
    if (b !== chorusBlock) { chorusBlock = b; if (b === idx && pos - lines[idx].start < 800) celebrate(lines[idx]); }
  } else if (lines && lines[idx] && !lines[idx].chorus) chorusBlock = -1;
  // YMCA finale: a big burst at the last "A", then side cannons until 8 s after the song ends
  if (ymcaSong && track && pos >= finaleAt) {
    if (now > rainUntil) bigBurst();
    rainUntil = now + (pos > track.duration_ms - 4000 ? 8000 : 300);
  }
  if (now < rainUntil && now - lastRain > 50) {
    lastRain = now;
    const o = { particleCount: 9, spread: 60, startVelocity: 64, colors: CONF, scalar: 1.5 };
    shoot({ ...o, angle: 60, origin: { x: 0, y: .75 } });
    shoot({ ...o, angle: 120, origin: { x: 1, y: .75 } });
  }
}

// ---------- controls (no on-screen text unless you press a key) ----------
let toastTimer;
function toast(msg) {
  $("toast").textContent = msg; $("toast").classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $("toast").classList.remove("show"), 1500);
}
const relayout = () => setTimeout(() => update(true), 50);
const fmtOffset = () => `${offset >= 0 ? "+" : ""}${(offset / 1000).toFixed(2)}s`;

// Tap Shift+Space the moment you hear the singer start a line: snaps the sync to that line.
const REACTION_MS = 150;
function tapSync() {
  if (!lines || !lines.length) return;
  const p = position() + offset;
  let best = null;
  const sungAt = l => l.w ? l.w[0][0] : l.start;
  for (const l of lines) if (l.text && (!best || Math.abs(sungAt(l) - p) < Math.abs(sungAt(best) - p))) best = l;
  if (!best || Math.abs(sungAt(best) - p) > 4000) return toast("Tap right when a line starts");
  offset += Math.round(sungAt(best) + REACTION_MS - p);
  store.set("offset", offset); update(true);
  toast(`Synced ${fmtOffset()}`);
}

// ---------- shared between every open page (laptop and TV) ----------
const PAGE_ID = Math.random().toString(36).slice(2);
const ACTION_KEYS = new Set(["y", "Y", "1", "2", "3"]);
let cmdSeq = -1;
const share = msg => fetch("/__cmd", { method: "POST", body: JSON.stringify({ from: PAGE_ID, ...msg }) }).catch(() => {});
const settingsNow = () => ({ offset, letterLead, beatLead, beatOn, theme, partyLook, cornersOn });
function applySettings(st) {
  if (!st) return;
  if (typeof st.offset === "number" && st.offset !== offset) { offset = st.offset; store.set("offset", offset); update(true); }
  if (typeof st.letterLead === "number") { letterLead = st.letterLead; store.set("letterLead", letterLead); }
  if (typeof st.beatLead === "number") { beatLead = st.beatLead; store.set("beatLead", beatLead); }
  if (typeof st.beatOn === "boolean") { beatOn = st.beatOn; store.set("beatOn", beatOn); }
  if (typeof st.partyLook === "boolean") { partyLook = st.partyLook; store.set("partyLook", partyLook); setLook(); }
  if (typeof st.cornersOn === "boolean") { cornersOn = st.cornersOn; store.set("cornersOn", cornersOn); setLook(); }
  if (typeof st.theme === "string" && st.theme !== theme && themeNames.includes(st.theme)) { theme = st.theme; store.set("theme", theme); applyTheme(); }
}
async function pollCmds() {
  try {
    const j = await (await fetch("/__cmd?since=" + Math.max(cmdSeq, 0), { cache: "no-store" })).json();
    if (cmdSeq < 0) applySettings(j.settings);      // just opened: take the current shared settings
    else for (const c of j.cmds) if (c.from !== PAGE_ID) {
      if (c.settings) applySettings(c.settings);
      if (c.key) doAction(c.key, c.at);
    }
    cmdSeq = j.seq;
  } catch {}
  setTimeout(pollCmds, 100);
}
pollCmds();
// effects you can fire by hand: 1 confetti, 2 fireworks, 3 big confetti; y / Shift+Y test YMCA
function doAction(key, at) {
  const wait = Math.max(0, (at || Date.now()) - Date.now());   // same machine, same clock: fire together
  setTimeout(() => {
    if (key === "1") burst();
    else if (key === "2") { const per = 470; [0, 1, 2, 3].forEach(i => setTimeout(() => launch(2, FLIGHT), i * per)); }
    else if (key === "3") bigBurst();
    else if (key === "y" || key === "Y") testYmca(key === "Y");
  }, wait);
}

addEventListener("keydown", e => {
  if (e.repeat && ACTION_KEYS.has(e.key)) return;
  if (ACTION_KEYS.has(e.key)) {
    const at = Date.now() + 150;                  // a moment for the other screen to hear about it
    share({ key: e.key, at }); doAction(e.key, at); return;
  }
  const before = JSON.stringify(settingsNow());
  handleKey(e);
  if (JSON.stringify(settingsNow()) !== before) share({ settings: settingsNow() });
});
function handleKey(e) {
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    offset += (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 500 : 100);
    store.set("offset", offset);
    toast(`Lyrics ${fmtOffset()} ${offset > 0 ? "earlier" : offset < 0 ? "later" : ""}`);
  } else if (e.key === " ") { e.preventDefault(); if (e.shiftKey) tapSync(); }   // plain Space does nothing (a stray press mid-show)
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
  } else if (e.key === "[" || e.key === "]") {
    beatLead += e.key === "]" ? 10 : -10;
    store.set("beatLead", beatLead); toast(`Beat ${beatLead} ms early`);
  } else if (e.key === "," || e.key === ".") {
    letterLead += e.key === "," ? 20 : -20;
    store.set("letterLead", letterLead); toast(`YMCA letters ${letterLead} ms early`);
  } else if (e.key === "b" || e.key === "B") {
    beatOn = !beatOn; store.set("beatOn", beatOn); toast(`Beat effects ${beatOn ? "on" : "off"}`);
  } else if (e.key === "g" || e.key === "G") {
    partyLook = !partyLook; store.set("partyLook", partyLook); setLook(); toast(`Gold lyrics ${partyLook ? "on" : "off"}`);
  } else if (e.key === "k" || e.key === "K") {
    cornersOn = !cornersOn; store.set("cornersOn", cornersOn); setLook(); toast(`Corner lights ${cornersOn ? "on" : "off"}`);
  } else if (e.key === "l" || e.key === "L") {
    localStorage.removeItem("token"); location.reload();
  }
}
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
  sessionStorage.setItem(LIVE_KEY, JSON.stringify({ at: Date.now(), track, lyr, playing, pos: position(), albumHues }));
}

function restoreState() {
  const s = JSON.parse(sessionStorage.getItem(LIVE_KEY) || "null");
  sessionStorage.removeItem(LIVE_KEY);
  if (!s || Date.now() - s.at > 15000) return false;
  track = s.track; playing = s.playing; albumHues = s.albumHues; applyTheme();
  basePos = s.pos + (s.playing ? Date.now() - s.at : 0); baseTime = performance.now();
  document.body.classList.toggle("paused", !playing);
  setYmcaSong(track);
  if (track && s.lyr) { lyricCache.set(track.id, Promise.resolve(s.lyr)); applyLyrics(s.lyr); }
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
      setTrack({ id: q.get("id") || "demo-" + (artist + "-" + name).replace(/\W+/g, "-"), name, artist, album: "", duration_ms: (+secs || 200) * 1000, image: q.get("img") || "" });
      playing = true; basePos = +(q.get("at") || 0) * 1000; baseTime = performance.now();
    }
    // &bpm=128[&lvl=0.8]: a steady fake beat, to see the pulse without the listener
    if (q.get("bpm") && track) beatLive = { id: track.id, ref: 0, period: 60000 / +q.get("bpm"), conf: 1, kick: 1, level: +(q.get("lvl") || .8) };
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
