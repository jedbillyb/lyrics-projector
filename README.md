# Lyrics Projector

Fullscreen synced lyrics for whatever Spotify is playing (any device on your account), over a moving colour background. Lyrics come from LRCLIB. Only the lyrics show on screen.

## Run

    python3 serve.py

Opens http://127.0.0.1:8888.

Timing: when the Spotify desktop app runs on the same machine, serve.py reads its exact position over MPRIS (`/__player`), so no login is needed and sync is within a few ms. Otherwise (e.g. playing from a phone) it falls back to the Spotify Web API: click Connect Spotify once. The Web API runs about 1.3s ahead of the real audio, so expect to nudge the sync in that mode.

Live reload: edits to `style.css` swap in place; edits to `app.js` or `index.html` reload the page with the song, lyrics and position carried over. An `app.js` with a syntax error is ignored, so the running screen keeps going.

Drag the window to the projector and press F.

## Keys

- Space: tap the moment a line starts being sung to snap the sync
- Left / Right: nudge sync 0.1s (Shift: 0.5s), 0 resets
- + / -: text size
- C: colour theme (album colours, Neon, Sunset, Ocean, Candy, Lime)
- F: fullscreen
- L: log out

Demo without Spotify: `http://127.0.0.1:8888/?demo=Queen|Bohemian Rhapsody|354&at=55` (add `&img=<cover url>` to test album colours)

Spotify app: "Lyrics Projector" on developer.spotify.com, redirect URI `http://127.0.0.1:8888/callback`.
