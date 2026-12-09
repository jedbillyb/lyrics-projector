# Lyrics Projector

Fullscreen synced lyrics for whatever Spotify is playing (any device on your account), over a moving colour background. Lyrics come from LRCLIB. Only the lyrics show on screen.

## Run

    python3 serve.py

Opens http://127.0.0.1:8888. Click Connect Spotify once; the login is remembered.

Drag the window to the projector and press F.

## Keys

- Left / Right: nudge sync 0.1s (Shift: 0.5s), 0 resets
- + / -: text size
- C: colour theme (album colours, Neon, Sunset, Ocean, Candy, Lime)
- F: fullscreen
- L: log out

Demo without Spotify: `http://127.0.0.1:8888/?demo=Queen|Bohemian Rhapsody|354&at=55` (add `&img=<cover url>` to test album colours)

Spotify app: "Lyrics Projector" on developer.spotify.com, redirect URI `http://127.0.0.1:8888/callback`.
