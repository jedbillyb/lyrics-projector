#!/usr/bin/env python3
"""Serve the lyrics projector at http://127.0.0.1:8888 (must match the Spotify redirect URI)."""
import http.server
import os
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = 8888


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/", "/callback", "/callback/"):
            self.path = "/index.html"
        return super().do_GET()

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    url = f"http://127.0.0.1:{PORT}/"
    print(f"Lyrics projector on {url}  (Ctrl+C to stop)")
    webbrowser.open(url)
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
