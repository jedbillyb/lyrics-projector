#!/usr/bin/env python3
"""Serve the lyrics projector at http://127.0.0.1:8888 (must match the Spotify redirect URI).

/__version reports file mtimes so the open page can live-reload:
style.css is hot-swapped in place, app.js / index.html trigger a state-preserving reload.
"""
import http.server
import json
import os
import subprocess
import time
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = 8888
WATCH = {"css": "style.css", "js": "app.js", "html": "index.html"}


def player():
    """Spotify desktop's own playback position over MPRIS (local, ~ms accurate)."""
    cmd = ["busctl", "--user", "--json=short", "get-property", "org.mpris.MediaPlayer2.spotify",
           "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "Position", "PlaybackStatus", "Metadata"]
    try:
        t0 = time.time()
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=1)
        t1 = time.time()
        pos, status, meta = [json.loads(l)["data"] for l in out.stdout.strip().splitlines()]
    except Exception:
        return {"ok": False}
    m = {k: v["data"] for k, v in meta.items()}
    tid = m.get("mpris:trackid", "")
    return {
        "ok": True,
        "t_ms": (t0 + t1) / 2 * 1000,
        "pos_ms": pos / 1000,
        "playing": status == "Playing",
        "id": tid.rsplit("/", 1)[-1] if "/track/" in tid else "",
        "title": m.get("xesam:title", ""),
        "artist": (m.get("xesam:artist") or [""])[0],
        "album": m.get("xesam:album", ""),
        "length_ms": m.get("mpris:length", 0) / 1000,
        "art": m.get("mpris:artUrl", ""),
    }


def mtimes():
    out = {}
    for k, f in WATCH.items():
        try:
            out[k] = os.stat(os.path.join(ROOT, f)).st_mtime_ns
        except OSError:
            out[k] = 0
    return out


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/__version", "/__player"):
            body = json.dumps(mtimes() if path == "/__version" else player()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path in ("/", "/callback", "/callback/"):
            self.path = "/index.html"
        return super().do_GET()

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    url = f"http://127.0.0.1:{PORT}/"
    print(f"Lyrics projector on {url}  (Ctrl+C to stop)")
    if "--no-open" not in __import__("sys").argv:
        webbrowser.open(url)
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
