# Lyrics Projector

Karaoke-style lyrics for whatever Spotify is playing, made for putting on a projector or TV at a party. Only the lyrics show on screen, over a lava-lamp colour background that pulses with the beat. Each word lights up as it's sung, timed from the actual audio rather than guessed: the app listens to Spotify's own output and lines the lyrics up with it using Whisper. Built for a school disco; runs on Linux with the Spotify desktop app.

![Lyrics filling word by word](docs/lyrics.jpg)

| Chorus: fireworks and confetti | YMCA: giant letters on each sung letter |
|---|---|
| ![Chorus with fireworks and confetti](docs/chorus.jpg) | ![Giant Y M C A letters with fireworks](docs/ymca.jpg) |

## Features

- Word-by-word timing learned from the real audio the first time a song plays, then reused offline
- Background colours from the album art, swelling on every beat (live beat tracking, saved beat maps)
- Fireworks and confetti as each chorus starts, sparkles that brighten in choruses
- Gold italic lyrics with a retro pink shadow on every song (G turns it off)
- Four corner lights that chase the beat (K turns them on for every song)
- An Uptown Funk mode: funk colours, corner lights always on, bursts on "just watch"
- A special YMCA mode: giant letters slam in on each sung letter, with a confetti finale
- Swear words show as stars (`****`)
- Open it on several screens (laptop and TV): effect and sync keys pressed on one happen on all of them
- Instrumental breaks hand over to a big note that pumps with the beat
- An idle screen while paused

## Run

    ./setup.sh          # once: word timing (Python venv + 140 MB Whisper model in ~/.local/share/lyrics-projector)
    python3 serve.py

Opens http://127.0.0.1:8888. Drag the window to the projector and press F. Song status: http://127.0.0.1:8888/status

## How timing works

- **Position:** with the Spotify desktop app on the same machine, serve.py reads its exact position over MPRIS, so no login is needed. Playing from a phone instead falls back to the Spotify Web API (click Connect Spotify once); that runs about 1.3 s ahead of the real audio, so expect to nudge the sync.
- **Lyrics:** line-timed lyrics from LRCLIB, cached in `cache/lyrics/`.
- **Word timing:** `listen.py` (started by serve.py) records only Spotify's own audio stream, places each sample at the song position Spotify reports, and force-aligns the known lyric lines to it with Whisper base.en (`wordsync.py`). Results go to `cache/words/`.
  - The first time a song plays, lines are learned a few seconds after they're sung. Until then a line fills with an estimate (its words spread at the song's own singing speed, measured from lines already heard), typically about 0.25 s off. Repeated lines (choruses) reuse real timing straight away.
  - Each alignment window also takes in the lines either side, so a line's first word can't swallow the gap before it and its last word can't grab the next line's audio. Ad-libs like "(hey)," are skipped without losing the words after them. Songs learned by the older aligner are learned again the next time they play (their old timing is patched until then).
  - From the second play on, every line uses real timing (about 0.1 s consistency).
  - To prep a set, play the playlist through once before the event. It records Spotify's own stream, so turning the laptop's volume down should be fine, but keep Spotify's own volume slider up. `/status` shows which songs are ready (if the percentages climb, it's working).
- **Beat:** `listen.py` also tracks the beat in the same stream (`beats.py`).
  - Live: a tempo and phase tracker over the last 8 s predicts the next beats, so pulses are drawn on time even though the TV shows pictures late. About 15 ms off on a steady kick.
  - Saved: when a song ends, its whole onset curve is beat-tracked and saved to `cache/beats/` (about 2 ms off). Later plays pulse from the very first beat, know where the drums drop out, and brighten with the song's loud parts.
- **Offline:** once a song has been played, its lyrics, word timing and album art are cached, so the show needs no internet (downloaded Spotify songs play offline too).

## Look

- Background: blobs of colour rise, drift and sink like a lava lamp. On every beat the colours swell in and brighten, then ease out (harder in loud parts); a beat can't fire twice, so there's no flicker. It also brightens with the song's energy and in choruses.
- Each word lifts gently as it's sung. Choruses (lines sung more than once, next to another repeated line) come up bigger.
- Intros, instrumental breaks, outros and songs without lyrics: the lyrics step aside for a big note that pumps with the beat. Only for breaks of 3 s or more; they come back 3 s before the next line, and the two never show at once.
- Uptown Funk (any song titled Uptown Funk): gold, pink, orange and magenta colours, gold italic lyrics with a retro pink shadow, bright sparkles all song, and four corner lights (gold, blue, orange, purple) that light up in turn, clockwise, on each beat. On every "just watch" all four flash with fireworks and gold confetti; "Hey, hey, hey, oh!" gets a gold burst.
- Paused, or nothing playing, for 2.5 s: the lyrics fade out and a big "DISCO" title takes over, its letters hopping in a wave, with bright sparkles and a firework every 7 s. It fades back the moment music plays.
- Album colours never include green, and keep to neighbouring colours (within 75° of the cover's main colour), so where the blobs overlap they never blend to olive or brown.
- Swear words are shown as stars, whole word (`****`), including hyphenated or cut-off spellings ("motherf-", "fu-fu-fuck"). Timing is unaffected.
- Mirror-ball sparkles drift slowly across the background, faint in verses and bright in choruses.
- Each chorus opens with eight fireworks, two per beat for four beats, and a little confetti from the bottom corners (fireworks-js and canvas-confetti, saved in `vendor/` so the show works offline; MIT and ISC licences).
- YMCA (any song titled YMCA): colours sweep slowly from cyan and blue through purple and pink to red and orange and back, always close neighbours, so they never blend to green or brown. Each time "Y.M.C.A." is sung, the lyrics zoom and blur away and giant Y, M, C, A letters slam in, each the moment it's sung: the listener aligns spelled-out words letter by letter (`sub` in `cache/words/`), and lines not heard that way yet copy the ones that were (Y held, then M-C-A quick). Letters start 200 ms early so each slam lands on the word (`,` / `.` nudge it). Each letter sets off fireworks that burst as it lands, every "A" fires confetti cannons from the bottom corners, and the song's last "Y.M.C.A." sets off a big burst, then cannons keep firing until 8 s after the end.

## Live changes

Edits to `style.css` swap in place. Edits to `app.js` or `index.html` reload the page with the song and position carried over. An `app.js` with a syntax error is ignored, so the running screen keeps going.

## Dashboard

Open http://127.0.0.1:8888/dash on the laptop to run the show from one page:

- A live picture of the TV (a screenshot of the TV output several times a second, with `grim`; set `TV_OUTPUT` if it isn't `HDMI-A-1`)
- Now playing with previous, play/pause and next (Spotify desktop over MPRIS)
- Up next: the Spotify queue (uses the Spotify login of the lyrics page in the same browser)
- Effect tiles, gold lyrics, corner lights, beat effects, colours and lyrics timing, applied to every open lyrics page (the same keys work on the dashboard: 1, 2, 3, Y, G, K, B, arrows, 0)

## Keys

Every page open on this server is linked: effect keys and sync settings (everything below except text size, fullscreen and log out) apply on all of them at once, so you can drive the TV from the laptop's window.

- 1: confetti, 2: fireworks, 3: big confetti burst
- Y: run one Y.M.C.A. over the current song to test the letters; Shift+Y also runs the finale. Afterwards it shows the frame rate (55 to 60 fps is good)
- Shift+Space: tap the moment a line starts being sung to snap the sync (plain Space does nothing, so a stray press can't knock it out)
- Left / Right: nudge sync 0.1s (Shift: 0.5s), 0 resets
- + / -: text size
- C: colour theme (album colours, Neon, Sunset, Ocean, Candy, Lime)
- B: beat effects on/off
- G: gold italic lyrics on/off (on by default; always on for Uptown Funk, never for YMCA)
- K: corner lights on/off for every song (off by default; always on for Uptown Funk)
- [ / ]: beat timing, 10 ms per press (starts 80 ms early, for the TV's picture delay). If pulses land after the kick, press ]
- , / .: YMCA letters 20 ms earlier / later per press
- F: fullscreen
- L: log out (Web API mode)

## Testing

Demo without Spotify: `http://127.0.0.1:8888/?demo=Queen|Bohemian Rhapsody|354&at=55`. Add `&img=<cover url>` to test album colours, `&id=<spotify track id>` to replay a song's learned word timing, or `&bpm=128` for a steady fake beat.

Spotify app: "Lyrics Projector" on developer.spotify.com, redirect URI `http://127.0.0.1:8888/callback`.
