#!/usr/bin/env python3
"""Serve the lyrics projector at http://127.0.0.1:8888 (must match the Spotify redirect URI).

  /__player   Spotify desktop's exact position over MPRIS (+ words_rev, live beat grid, beats_rev)
  /__lyrics   synced lyrics (LRCLIB, cached in cache/) merged with learned word timings
  /__beats    the current song's saved beat map (from an earlier play)
  /__art      album art, cached
  /__version  file mtimes, for live reload
  /status     which songs are ready (lyrics / word timing)

Also keeps listen.py running (word timing), when setup.sh has been run.
"""
import html
import http.server
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser

import lyrics

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = 8888
WATCH = {"css": "style.css", "js": "app.js", "html": "index.html"}
DATA = os.path.expanduser("~/.local/share/lyrics-projector")
VENV_PY = os.path.join(DATA, "venv", "bin", "python")
MODEL = os.path.join(DATA, "models", "base.en", "model.bin")
BEAT_PORT = 8890            # listen.py sends its live beat grid here (UDP, ~10 per second)
LIVE_BEAT = {"at": 0.0, "data": None}
MPRIS = ["busctl", "--user", "--json=short", "get-property", "org.mpris.MediaPlayer2.spotify",
         "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "Position", "PlaybackStatus", "Metadata"]


CTL = {"playpause": "PlayPause", "next": "Next", "prev": "Previous"}
TV_OUTPUT = os.environ.get("TV_OUTPUT", "HDMI-A-1")
TV_LOCK = threading.Lock()
TV_FRAME = {"at": 0.0, "data": b""}


def control(action):
    """Play/pause/skip in the Spotify desktop app over MPRIS (for the dashboard's buttons)."""
    m = CTL.get(action)
    if not m:
        return False
    return subprocess.run(["busctl", "--user", "call", "org.mpris.MediaPlayer2.spotify", "/org/mpris/MediaPlayer2",
                           "org.mpris.MediaPlayer2.Player", m], capture_output=True, timeout=2).returncode == 0


def tv_frame():
    """A small JPEG of what the TV shows right now (grim), shared between viewers, at most ~5 per second."""
    with TV_LOCK:
        if time.time() - TV_FRAME["at"] > .2:
            try:
                out = subprocess.run(["grim", "-o", TV_OUTPUT, "-t", "jpeg", "-q", "70", "-s", ".5", "-"],
                                     capture_output=True, timeout=3)
                TV_FRAME["data"] = out.stdout if out.returncode == 0 else b""
            except Exception:
                TV_FRAME["data"] = b""
            TV_FRAME["at"] = time.time()
        return TV_FRAME["data"]


def player():
    """Spotify desktop's own playback position over MPRIS (local, ~ms accurate)."""
    try:
        t0 = time.time()
        out = subprocess.run(MPRIS, capture_output=True, text=True, timeout=1)
        t1 = time.time()
        pos, status, meta = [json.loads(l)["data"] for l in out.stdout.strip().splitlines()]
    except Exception:
        return {"ok": False}
    m = {k: v["data"] for k, v in meta.items()}
    tid = m.get("mpris:trackid", "")
    tid = tid.rsplit("/", 1)[-1] if "/track/" in tid else ""
    return {
        "ok": True,
        "t_ms": (t0 + t1) / 2 * 1000,
        "pos_ms": pos / 1000,
        "playing": status == "Playing",
        "id": tid,
        "title": m.get("xesam:title", ""),
        "artist": (m.get("xesam:artist") or [""])[0],
        "album": m.get("xesam:album", ""),
        "length_ms": m.get("mpris:length", 0) / 1000,
        "art": m.get("mpris:artUrl", ""),
        "words_rev": lyrics.words_rev(tid) if tid else 0,
        "beat": live_beat(tid),
        "beats_rev": beats_rev(tid) if tid else 0,
    }


def beats_path(tid):
    return os.path.join(lyrics.CACHE, "beats", lyrics.safe(tid) + ".json")


def beats_rev(tid):
    try:
        return os.stat(beats_path(tid)).st_mtime_ns
    except OSError:
        return 0


def live_beat(tid):
    b = LIVE_BEAT["data"]
    return b if b and tid and b.get("id") == tid and time.time() - LIVE_BEAT["at"] < 2 else None


def watch_beats():
    """Receive listen.py's live beat grid."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", BEAT_PORT))
    while True:
        try:
            LIVE_BEAT["data"] = json.loads(s.recv(4096))
            LIVE_BEAT["at"] = time.time()
        except ValueError:
            pass


def watch_player():
    """Fetch lyrics + art for each new song as soon as it starts, page open or not (prep runs)."""
    last = None
    while True:
        p = player()
        if p.get("id") and p["id"] != last:
            last = p["id"]
            threading.Thread(target=lambda p=p: (
                lyrics.get_lyrics(p["id"], p["title"], p["artist"], p["album"], p["length_ms"] / 1000),
                p["art"] and lyrics.art(p["art"].replace("ab67616d0000b273", "ab67616d00001e02"))),
                daemon=True).start()
        time.sleep(1)


def keep_listener():
    """Run listen.py (word timing) and restart it if it stops."""
    if not (os.path.exists(VENV_PY) and os.path.exists(MODEL)):
        print("Word timing off: run ./setup.sh once to enable it.")
        return
    logf = open(os.path.join(lyrics.CACHE, "listen.log"), "a", buffering=1)
    while True:
        p = subprocess.Popen([VENV_PY, "-u", os.path.join(ROOT, "listen.py")], cwd=ROOT,
                             stdout=logf, stderr=subprocess.STDOUT)
        keep_listener.proc = p
        p.wait()
        time.sleep(5)


keep_listener.proc = None


def mtimes():
    out = {}
    for k, f in WATCH.items():
        try:
            out[k] = os.stat(os.path.join(ROOT, f)).st_mtime_ns
        except OSError:
            out[k] = 0
    return out


def status_page():
    rows = lyrics.status_rows()
    g = lyrics.global_shift()
    lead = (f"Spotify reports its position {g / 1000:.2f} s ahead of the actual sound; lyrics are corrected for that."
            if g is not None else "Spotify's audio delay will be measured once a song has played for a minute.")
    ready = sum(1 for r in rows if r["lines"] and r["words"] >= r["lines"] * 0.8)
    trs = "".join(
        f"<tr><td>{html.escape(r['title'])}</td><td>{html.escape(r['artist'])}</td>"
        f"<td>{'yes' if r['lines'] else ('none found' if r['has_lyrics'] is False else 'not yet')}</td>"
        f"<td>{(str(round(100 * r['words'] / r['lines'])) + '%') if r['lines'] else '-'}</td>"
        f"<td>{'yes' if r['beats'] else 'not yet'}</td></tr>"
        for r in rows)
    return f"""<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="10">
<title>Lyrics status</title>
<style>body{{font:15px system-ui,sans-serif;margin:2em;color:#000;background:#fff}}
table{{border-collapse:collapse}}td,th{{border-bottom:1px solid #ddd;padding:.35em 1em .35em 0;text-align:left}}</style>
<h1>Songs</h1><p>{ready} of {len(rows)} songs have word timing. Word timing is learned the first time a song plays.</p>
<p>{lead}</p>
<table><tr><th>Song</th><th>Artist</th><th>Lyrics</th><th>Words timed</th><th>Beat map</th></tr>{trs}</table>"""


# Every open lyrics page (laptop and TV) shares key presses: effects fire on all of them and
# sync settings stay the same. Pages poll /__cmd and POST what they did.
CMD_LOCK = threading.Lock()
CMDS = []           # [{seq, from, key, at}]
SETTINGS = {}       # latest offset, letterLead, beatLead, beatOn, theme
SEQ0 = int(time.time() * 1000)   # numbers keep rising across a restart, so open pages still see new commands


def cmd_state(since):
    with CMD_LOCK:
        seq = CMDS[-1]["seq"] if CMDS else SEQ0
        return {"seq": seq, "cmds": [c for c in CMDS if c["seq"] > since], "settings": SETTINGS}


def add_cmd(msg):
    with CMD_LOCK:
        if isinstance(msg.get("settings"), dict):
            SETTINGS.update(msg["settings"])
        seq = (CMDS[-1]["seq"] if CMDS else SEQ0) + 1
        CMDS.append({"seq": seq, "from": str(msg.get("from", "")), "key": msg.get("key"),
                     "at": msg.get("at"), "settings": msg.get("settings")})
        del CMDS[:-50]


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send(self, body, ctype="application/json", code=200):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path, _, query = self.path.partition("?")
        q = {k: v[0] for k, v in urllib.parse.parse_qs(query).items()}
        if path == "/__version":
            return self.send(json.dumps(mtimes()))
        if path == "/__player":
            return self.send(json.dumps(player()))
        if path == "/__cmd":
            return self.send(json.dumps(cmd_state(int(q.get("since", 0) or 0))))
        if path == "/__lyrics":
            tid = q.get("id", "")
            if not tid:
                return self.send('{"lines": null}', code=400)
            rec = lyrics.get_lyrics(tid, q.get("title", ""), q.get("artist", ""), q.get("album", ""),
                                    float(q.get("dur", 0) or 0))
            return self.send(json.dumps(lyrics.merged(tid, rec)))
        if path == "/__beats":
            rec = lyrics.read_json(beats_path(q.get("id", ""))) if q.get("id") else None
            return self.send(json.dumps(rec)) if rec else self.send(b"null", code=404)
        if path == "/__art":
            data = lyrics.art(q.get("u", ""))
            return self.send(data, "image/jpeg") if data else self.send(b"", "text/plain", 404)
        if path == "/__tv.jpg":
            data = tv_frame()
            return self.send(data, "image/jpeg") if data else self.send(b"", "text/plain", 404)
        if path in ("/dash", "/dash/"):
            self.path = "/dash.html"
            return super().do_GET()
        if path == "/status":
            return self.send(status_page(), "text/html; charset=utf-8")
        if path in ("/", "/callback", "/callback/"):
            self.path = "/index.html"
        if path.startswith("/cache/") or path.endswith(".py"):
            return self.send(b"", "text/plain", 404)
        return super().do_GET()

    def do_POST(self):
        path, _, query = self.path.partition("?")
        if path == "/__ctl":
            act = urllib.parse.parse_qs(query).get("do", [""])[0]
            return self.send(json.dumps({"ok": control(act)}))
        if path != "/__cmd":
            return self.send(b"", "text/plain", 404)
        try:
            n = min(int(self.headers.get("Content-Length", 0)), 10000)
            add_cmd(json.loads(self.rfile.read(n) or b"{}"))
        except (ValueError, json.JSONDecodeError):
            return self.send(b"{}", code=400)
        return self.send(b"{}")

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    url = f"http://127.0.0.1:{PORT}/"
    print(f"Lyrics projector on {url}  (song status: {url}status)  Ctrl+C to stop")
    signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))
    threading.Thread(target=watch_player, daemon=True).start()
    threading.Thread(target=keep_listener, daemon=True).start()
    threading.Thread(target=watch_beats, daemon=True).start()
    if "--no-open" not in sys.argv:
        webbrowser.open(url)
    try:
        http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
    finally:
        if keep_listener.proc:
            keep_listener.proc.terminate()
