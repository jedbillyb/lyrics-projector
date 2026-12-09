"""Synced lyrics from LRCLIB plus learned word timings, cached on disk so the show works offline.

Stdlib only: imported by serve.py (system python) and listen.py (venv python).
"""
import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(ROOT, "cache")
LYRICS_DIR = os.path.join(CACHE, "lyrics")
WORDS_DIR = os.path.join(CACHE, "words")
ART_DIR = os.path.join(CACHE, "art")
UA = "lyrics-projector/1.0"
RETRY_NONE_S = 24 * 3600        # re-ask LRCLIB about songs it had no lyrics for after a day
RETRY_FAIL_S = 60               # after a network error, wait before trying the same song again

for d in (LYRICS_DIR, WORDS_DIR, ART_DIR):
    os.makedirs(d, exist_ok=True)

_locks, _guard, _failed = {}, threading.Lock(), {}


def _lock(key):
    with _guard:
        return _locks.setdefault(key, threading.Lock())


def safe(track_id):
    return re.sub(r"[^A-Za-z0-9_-]", "_", track_id)[:120]


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def parse_lrc(text):
    out = []
    for raw in text.splitlines():
        tags = re.findall(r"\[(\d+):(\d+(?:\.\d+)?)\]", raw)
        body = re.sub(r"\[[^\]]*\]", "", raw).strip()
        for mm, ss in tags:
            out.append({"t": round((int(mm) * 60 + float(ss)) * 1000), "text": body})
    out.sort(key=lambda l: l["t"])
    return out


def clean_title(name):
    name = re.sub(r"\s*[-–]\s*(.*(remaster|version|edit|mix|live|mono|stereo|demo|acoustic).*)$", "", name, flags=re.I)
    name = re.sub(r"\s*[(\[](feat|with|ft)\.?[^)\]]*[)\]]", "", name, flags=re.I)
    name = re.sub(r"\s*\((from|taken from)[^)]*\)", "", name, flags=re.I)
    return name.strip()


def _get(path, **q):
    req = urllib.request.Request("https://lrclib.net/api/" + path + "?" + urllib.parse.urlencode(q),
                                 headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=8) as r:
        return json.load(r)


def fetch(title, artist, album, dur_s):
    """[{t (ms), text}] or None when LRCLIB has no synced lyrics. Raises on network errors."""
    try:
        j = _get("get", artist_name=artist, track_name=title, album_name=album, duration=round(dur_s))
        if j.get("syncedLyrics"):
            return parse_lrc(j["syncedLyrics"])
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
    for q in dict.fromkeys([title, clean_title(title)]):
        hits = [h for h in _get("search", artist_name=artist, track_name=q)
                if h.get("syncedLyrics") and abs((h.get("duration") or 0) - dur_s) <= 4]
        if hits:
            hits.sort(key=lambda h: abs(h["duration"] - dur_s))
            return parse_lrc(hits[0]["syncedLyrics"])
    return None


def lyrics_path(track_id):
    return os.path.join(LYRICS_DIR, safe(track_id) + ".json")


def words_path(track_id):
    return os.path.join(WORDS_DIR, safe(track_id) + ".json")


def get_lyrics(track_id, title="", artist="", album="", dur_s=0):
    """The cached record for a track, fetching from LRCLIB first if we don't have it yet."""
    path = lyrics_path(track_id)
    with _lock(track_id):
        rec = read_json(path)
        if rec and (rec.get("lines") is not None or time.time() - rec.get("fetched", 0) < RETRY_NONE_S):
            return rec
        if not title or time.time() - _failed.get(track_id, 0) < RETRY_FAIL_S:
            return rec
        try:
            lines = fetch(title, artist, album, dur_s)
        except Exception:
            _failed[track_id] = time.time()
            return rec
        rec = {"id": track_id, "title": title, "artist": artist, "album": album, "dur": dur_s,
               "lines": lines, "fetched": time.time()}
        write_json(path, rec)
        return rec


def words_rev(track_id):
    try:
        return os.stat(words_path(track_id)).st_mtime_ns // 1_000_000
    except OSError:
        return 0


def global_shift():
    """How far Spotify's position runs ahead of the sound (ms), measured over all songs heard."""
    return (read_json(os.path.join(CACHE, "sync.json")) or {}).get("shift")


def _skipped_words(text):
    """The first aligner (cache v1) never aligned the words after an ad-lib like "(hey),"."""
    words = text.split()
    for k, word in enumerate(words):
        if "(" in word:
            close = next((j for j in range(k, len(words)) if ")" in words[j]), None)
            if close is not None and close < len(words) - 1 and not words[close].endswith(")"):
                return True
    return False


def _tidy_v1(w, learned):
    """v1 timing, patched until the line is heard again: a first word that swallowed the gap
    before the line is cut to 1.5x the song's typical word length."""
    durs = sorted(e - s for a in learned.values() for s, e in (a.get("w") or []) if e > s)
    cap = min(700, max(350, 1.5 * durs[len(durs) // 2])) if durs else 600
    w = [list(x) for x in w]
    end = w[1][0] if len(w) > 1 else w[0][1]
    if end - w[0][0] > cap:
        w[0][0] = round(end - cap)
    return w


def merged(track_id, rec):
    """Lyrics for the page: lines with learned word timings (w), plus the measured lead (ms)
    to apply to lines that don't have word timings yet (null while nothing has been heard)."""
    if not rec or not rec.get("lines"):
        return {"lines": None, "shift": None, "rev": words_rev(track_id)}
    lines = [dict(l) for l in rec["lines"]]
    wrec = read_json(words_path(track_id)) or {}
    learned = wrec.get("lines", {})
    broken = False
    for i, l in enumerate(lines):
        a = learned.get(str(i))
        if a and a.get("text") == l["text"] and a.get("w"):
            if a.get("v", 1) >= 2:
                l["w"] = a["w"]
                if a.get("sub"):
                    l["sub"] = a["sub"]                 # spelled-out words: when each letter is sung
            elif not broken and not _skipped_words(l["text"]):   # (the line after one is off too)
                l["w"] = _tidy_v1(a["w"], learned)
            broken = a.get("v", 1) < 2 and _skipped_words(l["text"])
        else:
            broken = False
    for i, l in enumerate(lines[:-1]):                  # a word that runs into the next line: misheard
        nxt = lines[i + 1].get("w")
        if "w" in l and nxt and l["w"][-1][0] > nxt[0][0]:
            del l["w"]
            l.pop("sub", None)
    # a repeated line (chorus) is usually sung the same way: reuse the timing of one we've heard
    heard = {}
    for l in lines:
        if "w" in l:
            heard.setdefault(l["text"].lower(), (l["t"], l["w"], l.get("sub")))
    for l in lines:
        if "w" not in l and l["text"] and l["text"].lower() in heard:
            t0, w, sub = heard[l["text"].lower()]
            l["w"] = [[s - t0 + l["t"], e - t0 + l["t"]] for s, e in w]
            if sub:
                l["sub"] = {k: [[s - t0 + l["t"], e - t0 + l["t"]] for s, e in v] for k, v in sub.items()}
            l["r"] = 1
    shift = wrec.get("shift")
    if shift is None:
        shift = global_shift()
    return {"lines": lines, "shift": shift, "rev": words_rev(track_id)}


def art(url):
    """Album art bytes, cached (only Spotify's image CDN)."""
    if not url.startswith("https://i.scdn.co/image/"):
        return None
    path = os.path.join(ART_DIR, hashlib.sha1(url.encode()).hexdigest() + ".jpg")
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError:
        pass
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=8) as r:
            data = r.read()
    except Exception:
        return None
    with open(path + ".tmp", "wb") as f:
        f.write(data)
    os.replace(path + ".tmp", path)
    return data


def status_rows():
    rows = []
    for name in os.listdir(LYRICS_DIR):
        if not name.endswith(".json"):
            continue
        rec = read_json(os.path.join(LYRICS_DIR, name)) or {}
        lines = [l for l in (rec.get("lines") or []) if l["text"]]
        learned = (read_json(os.path.join(WORDS_DIR, name)) or {}).get("lines", {})
        rows.append({"title": rec.get("title", ""), "artist": rec.get("artist", ""),
                     "lines": len(lines), "has_lyrics": rec.get("lines") is not None,
                     "words": sum(1 for a in learned.values() if a.get("w")),
                     "beats": os.path.exists(os.path.join(CACHE, "beats", name)),
                     "fetched": rec.get("fetched", 0)})
    rows.sort(key=lambda r: -r["fetched"])
    return rows
