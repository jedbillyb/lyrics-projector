#!/usr/bin/env python3
"""Listens to Spotify's own audio stream and learns word timings for each song.

serve.py starts this with the venv python (see setup.sh). For every song that plays:
  1. capture only Spotify's stream (parec --monitor-stream), 16 kHz mono
  2. place every sample at the song position Spotify reports over MPRIS
  3. once a group of lyric lines has been heard, force-align them with Whisper (wordsync.py)
  4. write word times to cache/words/<track>.json (serve.py hands them to the page)

Spotify reports a position that runs ahead of the sound actually coming out (its own buffer).
Because words are stored in that same position clock, the page shows them exactly when they're
heard. The measured lead ("shift") is also saved per song and overall (cache/sync.json), so lines
of songs we haven't heard yet are corrected too.
"""
import ctypes
import json
import os
import queue
import re
import signal
import socket
import subprocess
import threading
import time

import numpy as np

import beats
import lyrics
from wordsync import SR, Aligner

L_CAP = 0.03          # s between a sample reaching the sound server and us reading it
CHUNK = 800           # samples per read (50 ms)
LEAD_PAD = 0.6        # s of audio kept before a window's first (or context) line
TAIL_PAD = 0.4        # s kept after the line that follows a window
UNSURE_TAIL = 1.2     # extra tail while we don't know Spotify's lead yet
MAX_WIN = 14.0        # s of lines per alignment window (Whisper's limit is 30)
MAX_GAP = 8.0         # s; a longer gap between lines starts a new group
BLOCK = 160           # coverage bookkeeping granularity (10 ms)
ALIGN_V = 2           # lines learned by an older aligner are learned again the next time they play
SYNC = os.path.join(lyrics.CACHE, "sync.json")
BEATS_DIR = os.path.join(lyrics.CACHE, "beats")
BEAT_UDP = ("127.0.0.1", 8890)  # serve.py hands the live beat grid to the page
os.makedirs(BEATS_DIR, exist_ok=True)


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def median(xs):
    xs = sorted(xs)
    return xs[len(xs) // 2] if xs else None


# ---------- where Spotify is in the song ----------
class Player:
    CMD = ["busctl", "--user", "--json=short", "get-property", "org.mpris.MediaPlayer2.spotify",
           "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "Position", "PlaybackStatus", "Metadata"]

    def __init__(self):
        self.lock = threading.Lock()
        self.snap = None
        threading.Thread(target=self._loop, daemon=True).start()

    def _poll(self):
        try:
            t0 = time.time()
            out = subprocess.run(self.CMD, capture_output=True, text=True, timeout=1)
            t1 = time.time()
            pos, status, meta = [json.loads(l)["data"] for l in out.stdout.strip().splitlines()]
        except Exception:
            return None
        m = {k: v["data"] for k, v in meta.items()}
        tid = m.get("mpris:trackid", "")
        if "/track/" not in tid:
            return None
        return {"id": tid.rsplit("/", 1)[-1], "pos": pos / 1e6, "t": (t0 + t1) / 2,
                "playing": status == "Playing", "dur": m.get("mpris:length", 0) / 1e6}

    def _loop(self):
        while True:
            s = self._poll()
            with self.lock:
                self.snap = s
            time.sleep(0.2)

    def at(self, wall):
        with self.lock:
            s = self.snap
        if not s:
            return None
        return s["id"], s["pos"] + (wall - s["t"] if s["playing"] else 0.0), s["playing"], s["dur"]


# ---------- one song's audio, indexed by song position ----------
class Track:
    def __init__(self, tid, dur):
        self.id = tid
        n = int((min(dur, 20 * 60) + 3) * SR)
        self.audio = np.zeros(n, np.float32)
        self.have = np.zeros(n // BLOCK + 1, bool)
        self.lines = None
        self.dur = dur
        self.groups = []              # [(line indexes, context line index or None)]
        self.started = set()
        self.deltas = []              # s, first sung word minus LRC time, per learned line
        self.off = None               # smoothed (song sample index - capture counter)
        self.counter = 0
        nf = len(self.audio) // beats.HOP + 1                     # beat analysis, per 10 ms frame
        self.on, self.bass, self.pow = (np.zeros(nf, np.float32) for _ in range(3))
        self.fhave = np.zeros(nf, bool)
        self.feat, self.tracker = beats.Features(), beats.Tracker()

    def write(self, i0, samples):
        i0 = max(0, i0)
        i1 = min(len(self.audio), i0 + len(samples))
        if i1 > i0:
            self.audio[i0:i1] = samples[:i1 - i0]
            self.have[i0 // BLOCK:(i1 - 1) // BLOCK + 1] = True

    def coverage(self, a, b):
        blk = self.have[max(0, int(a * SR) // BLOCK):max(0, int(b * SR) // BLOCK)]
        return blk.mean() if len(blk) else 0.0

    def next_t(self, i):
        return self.lines[i + 1]["t"] / 1000 if i + 1 < len(self.lines) else self.dur


def split_words(text):
    """Words of a line, and which are (parenthesised) ad-libs we don't align."""
    words, flags, inside = text.split(), [], False
    for w in words:
        if w.startswith("("):
            inside = True
        flags.append(inside)
        if ")" in w:                     # "(hey)," closes too
            inside = False
    if all(flags):
        flags = [False] * len(words)
    return words, flags


def spelled(word):
    """The letters of a spelled-out word like "Y.M.C.A.", else None. Each letter is aligned on
    its own, so the page can show each one as it's sung."""
    return re.findall(r"[A-Za-z]", word) if re.fullmatch(r"\W*(?:[A-Za-z]\.){2,}[A-Za-z]?\W*", word) else None


def needs_letters(text):
    return any(spelled(w) for w in text.split())


def plan(lines):
    """Group lyric lines for alignment. Each group after the first in a run carries the line
    before it as context, so lead-in audio is soaked up by a line we already have."""
    groups, cur, ctx = [], [], None

    def flush(contiguous):
        nonlocal ctx
        if cur:
            groups.append((list(cur), ctx))
            ctx = cur[-1] if contiguous else None
            cur.clear()

    for i, l in enumerate(lines):
        if not l["text"].strip():
            flush(False)
            ctx = None
            continue
        if cur and l["t"] - lines[cur[-1]]["t"] > MAX_GAP * 1000:
            flush(False)
        elif cur and (l["t"] - lines[cur[0]]["t"]) / 1000 > MAX_WIN:
            flush(True)
        cur.append(i)
    flush(False)
    return groups


# ---------- the listener ----------
class Listener:
    def __init__(self):
        self.player = Player()
        self.aligner = Aligner(threads=4)
        self.jobs = queue.Queue()
        self.track = None
        self.n = 0
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sync = lyrics.read_json(SYNC) or {}
        self.song_shifts = sync.get("songs", {})
        threading.Thread(target=self._worker, daemon=True).start()

    def lead(self, tr):
        """Our best guess (s) of how far Spotify's position runs ahead of the sound, or None."""
        if len(tr.deltas) >= 3:
            return median(tr.deltas)
        g = median(list(self.song_shifts.values()))
        return g / 1000 if g is not None else None

    # -- capture --
    @staticmethod
    def spotify_stream():
        try:
            out = subprocess.run(["pactl", "-f", "json", "list", "sink-inputs"], capture_output=True, text=True, timeout=2)
            for x in json.loads(out.stdout):
                if (x.get("properties", {}).get("application.name") or "").lower() == "spotify":
                    return x["index"]
        except Exception:
            pass
        return None

    def run(self):
        while True:
            idx = self.spotify_stream()
            if idx is None:
                time.sleep(2)
                continue
            p = subprocess.Popen(["parec", f"--monitor-stream={idx}", "--rate=16000", "--channels=1",
                                  "--format=s16le", "--latency-msec=20", "--raw"],
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            threading.Thread(target=self._watch_stream, args=(p, idx), daemon=True).start()
            log("listening to Spotify stream", idx)
            try:
                while True:
                    data = p.stdout.read(CHUNK * 2)
                    if len(data) < CHUNK * 2:
                        break
                    self.on_chunk(np.frombuffer(data, np.int16).astype(np.float32) / 32768, time.time())
            finally:
                p.kill()
                p.wait()
            time.sleep(0.5)

    def _watch_stream(self, p, idx):
        """Spotify sometimes opens a new stream (after a pause): follow it."""
        while p.poll() is None:
            time.sleep(3)
            if self.spotify_stream() != idx:
                p.kill()

    def on_chunk(self, samples, t_read):
        st = self.player.at(t_read - L_CAP - len(samples) / SR)
        if not st or not st[2]:
            if self.track:
                self.track.off = None
            return
        tid, pos, _, dur = st
        if not self.track or self.track.id != tid:
            if self.track:
                threading.Thread(target=self.save_beats, args=(self.track,), daemon=True).start()
            self.track = Track(tid, dur)
            log("track", tid)
        tr = self.track
        target = pos * SR - tr.counter
        if tr.off is None or abs(target - tr.off) > 0.3 * SR:     # start, seek or resume: lock on
            tr.off = target
            tr.feat, tr.tracker = beats.Features(), beats.Tracker()
        else:                                                     # follow slow clock drift
            tr.off += 0.02 * (target - tr.off)
        i0 = int(round(tr.counter + tr.off))
        tr.write(i0, samples)
        tr.counter += len(samples)
        self.n += 1
        self.beat(tr, i0, samples)
        if self.n % 10 == 0:
            self.schedule(tr, pos)

    # -- beat: live grid for the page, and the whole song's onsets for its saved beat map --
    def beat(self, tr, i0, samples):
        on, bass, loud, valid = tr.feat.push(samples)
        t = (i0 - (beats.NFFT - beats.HOP) + beats.HOP * np.arange(len(on))) / SR + beats.ONSET_AT
        fi = np.round(t * beats.FPS).astype(int)
        ok = valid & (fi >= 0) & (fi < len(tr.on))
        tr.on[fi[ok]], tr.bass[fi[ok]], tr.pow[fi[ok]] = on[ok], bass[ok], 10 ** (loud[ok] / 10)
        tr.fhave[fi[ok]] = True
        tr.tracker.push(np.where(valid, on, 0), np.where(valid, bass, 0), loud, t[-1])
        if self.n % 2:
            return
        tr.tracker.estimate()
        st = tr.tracker.state()
        if st:
            st["id"] = tr.id
            try:
                self.sock.sendto(json.dumps(st).encode(), BEAT_UDP)
            except OSError:
                pass

    def save_beats(self, tr):
        """A song finished (or was left): merge what we heard with earlier plays, save its beat map."""
        try:
            base = os.path.join(BEATS_DIR, lyrics.safe(tr.id))
            on, bass, pw, have = tr.on, tr.bass, tr.pow, tr.fhave
            if have.sum() < 10 * beats.FPS:
                return
            try:
                with np.load(base + ".npz") as old:
                    k = min(len(have), len(old["have"]))
                    fill = old["have"][:k] & ~have[:k]
                    for a, name in ((on, "on"), (bass, "bass"), (pw, "pow")):
                        a[:k][fill] = old[name][:k][fill].astype(np.float32)
                    have[:k] |= old["have"][:k]
            except (OSError, KeyError, ValueError):
                pass
            with open(base + ".npz.tmp", "wb") as f:
                np.savez_compressed(f, on=on.astype(np.float16), bass=bass.astype(np.float16),
                                    pow=pw.astype(np.float16), have=have)
            os.replace(base + ".npz.tmp", base + ".npz")
            grid = beats.song_grid(on, bass, pw, have)
            if grid:
                lyrics.write_json(base + ".json", grid)
                log(f"beat map {tr.id}: {grid['bpm']} bpm, {len(grid['beats'])} beats, "
                    f"{have.mean() * 100:.0f}% heard")
        except Exception as e:
            log("beat map failed:", repr(e))

    # -- deciding what to align --
    def schedule(self, tr, pos):
        if tr.lines is None:
            rec = lyrics.read_json(lyrics.lyrics_path(tr.id))
            if not rec or not rec.get("lines"):
                return
            tr.lines = rec["lines"]
            tr.dur = rec.get("dur") or tr.dur
            tr.groups = plan(tr.lines)
            done = lyrics.read_json(lyrics.words_path(tr.id)) or {}
            learned = done.get("lines", {})
            for k, (idxs, _) in enumerate(tr.groups):             # already learned on an earlier play
                if all(learned.get(str(i), {}).get("text") == tr.lines[i]["text"]
                       and learned[str(i)].get("v", 1) >= ALIGN_V
                       and ("sub" in learned[str(i)] or not needs_letters(tr.lines[i]["text"])) for i in idxs):
                    tr.started.add(k)
            tr.deltas = [(a["w"][0][0] - a["t"]) / 1000 for a in learned.values() if a.get("w")]
            log(f"{len(tr.lines)} lines, {len(tr.groups)} groups, {len(tr.started)} already learned")
        lead = self.lead(tr)
        d = lead if lead is not None else 0.0
        for k, (idxs, ctx) in enumerate(tr.groups):
            if k in tr.started:
                continue
            first = ctx if ctx is not None else idxs[0]
            a = tr.lines[first]["t"] / 1000 + d - LEAD_PAD
            last = idxs[-1]
            b = min(tr.next_t(last) + TAIL_PAD, tr.lines[last]["t"] / 1000 + MAX_GAP) + d
            # the line after the group goes in too, so the window's last word can't grab its audio
            tail = last + 1 if last + 1 < len(tr.lines) and tr.lines[last + 1]["text"].strip() \
                and tr.lines[last + 1]["t"] - tr.lines[last]["t"] <= MAX_GAP * 1000 else None
            if tail is not None:
                bt = min(tr.next_t(tail) + TAIL_PAD, tr.lines[tail]["t"] / 1000 + MAX_GAP) + d
                if bt + (UNSURE_TAIL if lead is None else 0) - a <= 29.5:
                    b = bt
                else:
                    tail = None
            if lead is None:
                b += UNSURE_TAIL
            b = min(b, a + 29.5)
            if pos < b + 0.2:
                continue
            tr.started.add(k)
            if tr.coverage(a, b) < 0.97:     # joined late or skipped: learn it next time it plays
                continue
            i0, i1 = max(0, int(a * SR)), int(b * SR)
            use = ([ctx] if ctx is not None else []) + idxs + ([tail] if tail is not None else [])
            self.jobs.put((tr, a, tr.audio[i0:i1].copy(), use, ctx is not None, tail is not None, lead))

    # -- aligning --
    def _worker(self):
        while True:
            job = self.jobs.get()
            try:
                self.align(*job)
            except Exception as e:
                log("align failed:", repr(e))

    def align(self, tr, a, audio, use, has_ctx, has_tail, lead):
        t0 = time.time()
        lines = [tr.lines[i] for i in use]
        parts = [split_words(l["text"]) for l in lines]
        # spelled-out words go in letter by letter ("Y. M. C. A."), and come back together below
        texts = [" ".join(" ".join(c + "." for c in spelled(w)) if spelled(w) else w
                          for w, ad in zip(words, flags) if not ad) for words, flags in parts]
        res = self.aligner.align(audio, texts)
        # the gap before a line gets stretched onto its first word: like Whisper's own word
        # timestamps, cap a line's first word (here 1.5x the typical word length)
        durs = [e - s for line in res for s, e, _ in line if e > s]
        max_first = min(0.7, max(0.35, 1.5 * median(durs))) if durs else 0.6
        out = {}
        for n, (i, l, (words, flags), main) in enumerate(zip(use, lines, parts, res)):
            if (has_ctx and n == 0) or (has_tail and n == len(use) - 1) or not main:
                continue                                          # context lines: only there to soak up audio
            lrc = l["t"] / 1000
            s0, e0, _ = main[0]
            s0 = max(s0, e0 - max_first)
            if n == 0:
                # first line with nothing before it: lead-in music gets stretched onto the first
                # word, so trust where it ends and give it a plausible length
                w0 = next(w for w, ad in zip(words, flags) if not ad)
                s0 = max(s0, e0 - min(0.9, 0.15 + 0.055 * len(w0)))
            first = a + s0
            lo, hi = (lrc + lead - 1.0, lrc + lead + 1.5) if lead is not None else (lrc - 1.0, lrc + 2.2)
            if not lo <= first <= hi:
                continue                                          # alignment wandered: keep line-level
            times, sub, k, prev_end = [], {}, 0, None
            for j, (w, ad) in enumerate(zip(words, flags)):
                if ad:                                            # ad-lib: lights up after the word before it
                    s = prev_end if prev_end is not None else first
                    times.append([s, s])
                    continue
                n_parts = len(spelled(w) or [w])
                bits = [(a + (s0 if k + q == 0 else bs), a + be) for q, (bs, be, _) in enumerate(main[k:k + n_parts])]
                k += n_parts
                s, e = bits[0][0], bits[-1][1]
                times.append([s, max(s, e)])
                if n_parts > 1:
                    sub[str(j)] = [[round(bs * 1000), round(max(bs, be) * 1000)] for bs, be in bits]
                prev_end = e
            out[str(i)] = {"text": l["text"], "t": l["t"],
                           "w": [[round(s * 1000), round(e * 1000)] for s, e in times],
                           "p": round(float(np.mean([m[2] for m in main])), 3), "v": ALIGN_V}
            if sub:
                out[str(i)]["sub"] = sub
            tr.deltas.append(first - lrc)
        if out:
            path = lyrics.words_path(tr.id)
            rec = lyrics.read_json(path) or {"v": 1, "model": "base.en", "lines": {}}
            rec["lines"].update(out)
            if len(tr.deltas) >= 3:
                rec["shift"] = round(median(tr.deltas) * 1000)
                self.song_shifts[tr.id] = rec["shift"]
                lyrics.write_json(SYNC, {"songs": self.song_shifts,
                                         "shift": median(list(self.song_shifts.values()))})
            lyrics.write_json(path, rec)
        log(f"aligned lines {use[0]}-{use[-1]}{' (+context)' if has_ctx or has_tail else ''}: "
            f"kept {len(out)}/{len(use) - has_ctx - has_tail}"
            f" in {time.time() - t0:.2f}s, lead {self.lead(tr) if self.lead(tr) is not None else '?'}")


if __name__ == "__main__":
    try:
        ctypes.CDLL("libc.so.6").prctl(1, signal.SIGTERM)     # exit when serve.py does
        os.nice(10)
    except Exception:
        pass
    log("loading model")
    Listener().run()
