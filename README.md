# Lyrics Projector

Fullscreen synced lyrics for whatever Spotify is playing, over a moving colour background. Only the lyrics show on screen. Lines light up word by word, timed from the actual audio.

## Run

    ./setup.sh          # once: word timing (Python venv + 140 MB Whisper model in ~/.local/share/lyrics-projector)
    python3 serve.py

Opens http://127.0.0.1:8888. Drag the window to the projector and press F. Song status: http://127.0.0.1:8888/status

## How timing works

- **Position:** with the Spotify desktop app on the same machine, serve.py reads its exact position over MPRIS, so no login is needed. Playing from a phone instead falls back to the Spotify Web API (click Connect Spotify once); that runs about 1.3 s ahead of the real audio, so expect to nudge the sync.
- **Lyrics:** line-timed lyrics from LRCLIB, cached in `cache/lyrics/`.
- **Word timing:** `listen.py` (started by serve.py) records only Spotify's own audio stream, places each sample at the song position Spotify reports, and force-aligns the known lyric lines to it with Whisper base.en (`wordsync.py`). Results go to `cache/words/`.
  - The first time a song plays, lines are learned a few seconds after they're sung. Until then a line fills with an estimate (its words spread at the song's own singing speed, measured from lines already heard), typically about 0.25 s off. Repeated lines (choruses) reuse real timing straight away.
  - From the second play on, every line uses real timing (about 0.1 s consistency).
  - To prep a set, play the playlist through once before the event. It records Spotify's own stream, so turning the laptop's volume down should be fine, but keep Spotify's own volume slider up. `/status` shows which songs are ready (if the percentages climb, it's working).
- **Offline:** once a song has been played, its lyrics, word timing and album art are cached, so the show needs no internet (downloaded Spotify songs play offline too).

## Live changes

Edits to `style.css` swap in place. Edits to `app.js` or `index.html` reload the page with the song and position carried over. An `app.js` with a syntax error is ignored, so the running screen keeps going.

## Keys

- Space: tap the moment a line starts being sung to snap the sync
- Left / Right: nudge sync 0.1s (Shift: 0.5s), 0 resets
- + / -: text size
- C: colour theme (album colours, Neon, Sunset, Ocean, Candy, Lime)
- F: fullscreen
- L: log out (Web API mode)

## Testing

Demo without Spotify: `http://127.0.0.1:8888/?demo=Queen|Bohemian Rhapsody|354&at=55`. Add `&img=<cover url>` to test album colours, or `&id=<spotify track id>` to replay a song's learned word timing.

Spotify app: "Lyrics Projector" on developer.spotify.com, redirect URI `http://127.0.0.1:8888/callback`.
