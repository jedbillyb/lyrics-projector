"""Beat analysis of Spotify's stream, for the background pulse. listen.py runs it (venv: numpy).

Live: every 10 ms frame of audio gets an onset strength (spectral flux, bass weighted) and a
loudness. A tempo/phase tracker turns the last 8 s into a beat grid (a beat time + period) that
the page extrapolates, so pulses can be drawn on time even though the TV shows them late.

Saved: once a song has been heard, its whole onset curve is beat-tracked with dynamic programming
(Ellis 2007, as in librosa) and written to cache/beats/<track>.json, so later plays pulse on every
beat from the first one, and know how loud each part of the song is.
"""
import numpy as np

SR, NFFT, HOP = 16000, 1024, 160
FPS = SR // HOP                     # 100 frames per second
ONSET_AT = 0.043                    # s from a frame's first sample to an onset that peaks there (calibrated)
BPM_LO, BPM_HI, BPM_MID, BPM_OCT = 70, 165, 115, 0.6
RING = 8 * FPS                      # live tracker looks at the last 8 s


def _bands(n=40, fmin=30.0, fmax=5000.0):
    freqs = np.arange(NFFT // 2 + 1) * SR / NFFT
    edges = np.geomspace(fmin, fmax, n + 2)
    m = np.zeros((n, len(freqs)), np.float32)
    for b in range(n):
        lo, c, hi = edges[b:b + 3]
        m[b] = np.clip(np.minimum((freqs - lo) / (c - lo), (hi - freqs) / (hi - c)), 0, None)
        if not m[b].any():
            m[b, np.argmin(abs(freqs - c))] = 1
    return m, edges[1:-1]


class Features:
    """Feed chunks of audio (a multiple of HOP samples); get per-frame onset, bass onset, loudness."""

    def __init__(self):
        self.win = np.hanning(NFFT + 1)[:-1].astype(np.float32)
        self.bands, centers = _bands()
        self.bass = centers < 150
        self.carry = np.zeros(NFFT - HOP, np.float32)
        self.prev = []
        self.pushed = 0

    def push(self, samples):
        """Frame k of the result starts NFFT - HOP - k * HOP samples before this chunk's first sample.
        Returns onset, bass onset, loudness (dB) and which frames are real (not the zero lead-in)."""
        buf = np.concatenate([self.carry, samples])
        n = len(samples) // HOP
        frames = buf[np.arange(NFFT)[None, :] + HOP * np.arange(n)[:, None]] * self.win
        db = 10 * np.log10((np.abs(np.fft.rfft(frames, axis=1)) ** 2) @ self.bands.T + 1e-9)
        loud = 10 * np.log10((frames ** 2).mean(axis=1) * 2.67 + 1e-10)
        hist = self.prev + list(db)
        p = len(self.prev)
        onset, bass = np.zeros(n, np.float32), np.zeros(n, np.float32)
        for k in range(n):
            if p + k >= 2:
                d = np.maximum(0, hist[p + k] - hist[p + k - 2])
                bass[k] = d[self.bass].mean()
                onset[k] = d.mean() + bass[k]
        self.prev = hist[-2:]
        self.carry = buf[-(NFFT - HOP):]
        valid = self.pushed - (NFFT - HOP) + HOP * np.arange(n) >= 2 * HOP
        self.pushed += len(samples)
        return onset, bass, loud.astype(np.float32), valid


def _autocorr(x):
    x = x - x.mean()
    f = np.fft.rfft(x, 2 * len(x))
    ac = np.fft.irfft(f * np.conj(f))[:len(x)]
    return ac / ac[0] if ac[0] > 0 else None


_LAGS = np.arange(int(FPS * 60 / BPM_HI), int(FPS * 60 / BPM_LO) + 1)
_PRIOR = np.exp(-0.5 * (np.log2(60 * FPS / _LAGS / BPM_MID) / BPM_OCT) ** 2)


def _refine(ac, k):
    """Beat period (frames, fractional) at lag index k, by parabolic interpolation."""
    L = float(_LAGS[k])
    if 0 < k < len(_LAGS) - 1:
        a, b, c = ac[_LAGS[k] - 1], ac[_LAGS[k]], ac[_LAGS[k] + 1]
        den = a - 2 * b + c
        if den < 0:
            L += max(-0.5, min(0.5, 0.5 * (a - c) / den))
    return L


def tempo(env):
    """Beat period in frames for a whole onset curve, or None."""
    ac = _autocorr(env)
    if ac is None or len(ac) <= _LAGS[-1] + 1:
        return None
    return _refine(ac, int(np.argmax(ac[_LAGS] * _PRIOR)))


class Tracker:
    """Live beat grid from the newest 8 s. push() frames as they come; state() for the page."""

    PHASE_BASS = 10.0     # the pulse should land on the kick: phase mostly from bass onsets
    FIT_P = 0.3

    def __init__(self):
        self.on = np.zeros(RING, np.float32)
        self.bass = np.zeros(RING, np.float32)
        self.pow = np.zeros(RING, np.float32)
        self.n = 0                                  # frames pushed
        self.t_end = None                           # song time (s) of the newest frame's onset point
        self.P = None                               # beat period, frames
        self.ref = None                             # a beat, as a frame count (same scale as self.n)
        self.alt, self.alt_n, self.locked, self.miss = None, 0, 0, 0
        self.conf = 0.0
        self.kref, self.lref = 8.0, -9.0            # running peaks for kick strength and loudness
        self.kick, self.level = 0.0, 0.5

    def push(self, onset, bass, loud, t_last):
        k = len(onset)
        for arr, new in ((self.on, onset), (self.bass, bass), (self.pow, 10 ** (loud / 10))):
            arr[:-k] = arr[k:]
            arr[-k:] = new
        self.n += k
        self.t_end = t_last

    def estimate(self):
        m = min(self.n, RING)
        if m < 3 * FPS:
            return
        env = self.on[-m:]
        ac = _autocorr(env)
        if ac is None or len(ac) <= _LAGS[-1] + 1:
            self.conf *= 0.8
            return
        score = ac[_LAGS] * _PRIOR
        k = int(np.argmax(score))
        best = _refine(ac, k)
        if self.P is None:
            self.P = best
        else:
            kc = int(np.clip(round(self.P) - _LAGS[0], 0, len(_LAGS) - 1))
            lo, hi = max(0, kc - 1), min(len(_LAGS), kc + 2)
            kk = lo + int(np.argmax(score[lo:hi]))
            if score[kk] >= 0.7 * score[k]:            # current tempo still fits: follow it
                self.P += 0.2 * (_refine(ac, kk) - self.P)
                self.alt_n = 0
            else:                                      # another tempo wins: switch only if it keeps
                if self.alt is not None and abs(best - self.alt) < 2:      # winning (songs rarely
                    self.alt_n += 1                    # change tempo; breakdowns fool the estimate)
                else:
                    self.alt, self.alt_n = best, 1
                r = best / self.P
                related = any(abs(r - q) < 0.04 * q for q in (0.5, 2 / 3, 0.75, 4 / 3, 1.5, 2))
                if self.alt_n >= (10 if self.locked < 30 else 80 if related else 40):
                    self.P, self.alt_n, self.ref, self.locked = best, 0, None, 0
        self.locked += 1

        # phase: where a comb over the last 8 beats lines up best with the onsets (kick weighted)
        sm = np.convolve(env + self.PHASE_BASS * self.bass[-m:], [0.25, 0.5, 0.25], mode="same")
        Pi = int(np.ceil(self.P))
        comb = np.zeros(Pi)
        for b in range(8):
            idx = m - 1 - int(round(b * self.P)) - np.arange(Pi)
            ok = idx >= 0
            comb[ok] += 0.85 ** b * sm[idx[ok]]
        phi = int(np.argmax(comb))
        z = (comb[phi] - comb.mean()) / (comb.std() + 1e-9)
        # refine: the actual peak near each tooth of the comb, then a straight line through them
        # (gives this moment's exact period and the newest beat to a fraction of a frame)
        xs, ys, ws = [], [], []
        for b in range(8):
            c = int(round(m - 1 - phi - b * self.P))
            lo, hi = c - 4, c + 5
            if lo < 0 or hi > m:
                continue
            seg = sm[lo:hi]
            j = int(np.argmax(seg))
            y = float(lo + j)
            if 0 < j < len(seg) - 1:
                den = seg[j - 1] - 2 * seg[j] + seg[j + 1]
                if den < 0:
                    y += 0.5 * (seg[j - 1] - seg[j + 1]) / den
            xs.append(-b)
            ys.append(y)
            ws.append(seg[j] + 1e-6)
        last = self.n - 1 - phi
        if len(xs) >= 4:
            W = np.array(ws) / sum(ws)
            X, Y = np.array(xs, float), np.array(ys)
            xm, ym = (W * X).sum(), (W * Y).sum()
            slope = (W * (X - xm) * (Y - ym)).sum() / ((W * (X - xm) ** 2).sum() + 1e-9)
            if abs(slope - self.P) < 0.04 * self.P:
                self.P += self.FIT_P * (slope - self.P)
                last = self.n - m + (ym - slope * xm)
        if self.ref is None:
            self.ref = float(last)
        else:
            pred = self.ref + round((last - self.ref) / self.P) * self.P
            e = last - pred
            if abs(e) <= 0.2 * self.P:
                self.ref, self.miss = pred + 0.3 * e, 0
            else:
                self.ref, self.miss = pred, self.miss + 1
                if self.miss >= 6:
                    self.ref, self.miss = float(last), 0
        self.conf += 0.3 * (float(np.clip((z - 1.8) / 1.8, 0, 1)) - self.conf)

        # how hard the kick hits on the last 4 beats, and how loud it is (both vs this song so far)
        hits = []
        for b in range(4):
            i = int(round(self.ref - b * self.P)) - (self.n - m)
            if 3 <= i < m - 3:
                hits.append(self.bass[-m:][i - 3:i + 4].max())
        if hits:
            kraw = float(np.mean(hits))
            self.kref = max(kraw, self.kref * 0.998)
            self.kick = min(1.0, kraw / self.kref)
        db = 10 * np.log10(self.pow[-min(m, FPS):].mean() + 1e-10)
        self.lref = max(db, self.lref - 0.005)
        self.level = float(np.clip((db - self.lref + 12) / 12, 0, 1))

    def state(self):
        """Beat grid in song milliseconds, for the page."""
        if self.P is None or self.ref is None or self.t_end is None:
            return None
        ref_s = self.t_end - (self.n - 1 - self.ref) / FPS
        return {"ref": round(float(ref_s) * 1000, 1), "period": round(float(self.P) * 1000 / FPS, 2),
                "conf": round(float(self.conf), 2), "kick": round(float(self.kick), 2),
                "level": round(float(self.level), 2)}


def song_grid(onset, bass, power, have):
    """Beats for a whole song (arrays per frame, frame i = song time i / FPS), or None.

    Returns {"bpm", "beats": [ms], "s": [0-9 kick strength per beat], "lvl": [0-99 loudness per
    100 ms, -1 where unheard], "cov": [[from_ms, to_ms], ...] where the song has been heard}."""
    n = len(onset)
    if have.sum() < 20 * FPS:
        return None
    env = np.where(have, onset, 0).astype(np.float64)
    P = tempo(env)
    if P is None:
        return None
    # dynamic programming: best path of beats through the onsets, each gap close to the period
    Pr = int(round(P))
    g = np.exp(-0.5 * (np.arange(-Pr, Pr + 1) * 32.0 / P) ** 2)
    local = np.convolve(env / (env.std() + 1e-9), g, "same")
    window = np.arange(-2 * Pr, -int(round(Pr / 2)) + 1)
    txwt = -100.0 * np.log(-window / P) ** 2
    cum = np.zeros(n)
    back = np.full(n, -1)
    first, top = True, local.max()
    for i in range(n):
        z = i + window
        ok = z >= 0
        if ok.any():
            cand = cum[z[ok]] + txwt[ok]
            j = int(np.argmax(cand))
            cum[i] = local[i] + cand[j]
            if not (first and local[i] < 0.01 * top):
                back[i] = z[ok][j]
                first = False
        else:
            cum[i] = local[i]
    maxes = np.r_[False, (cum[1:-1] > cum[:-2]) & (cum[1:-1] >= cum[2:]), False]
    if not maxes.any():
        return None
    med = np.median(cum[maxes])
    tail = int(np.flatnonzero(maxes & (cum * 2 > med)).max())
    beats = [tail]
    while back[beats[-1]] >= 0:
        beats.append(int(back[beats[-1]]))
    beats = np.array(beats[::-1])
    beats = beats[have[beats]]
    # kick strength per beat, against this song's strong beats
    hits = np.array([bass[max(0, b - 3):b + 4].max() for b in beats])
    ref = np.percentile(hits, 90) if len(hits) else 1
    s = np.clip(np.round(hits / (ref + 1e-9) * 9), 0, 9).astype(int)
    # loudness per 100 ms, 0 = this song's quiet parts, 99 = its loud parts
    m10 = n // 10
    pw = power[:m10 * 10].reshape(m10, 10).mean(axis=1)
    hv = have[:m10 * 10].reshape(m10, 10).mean(axis=1) > 0.5
    db = 10 * np.log10(pw + 1e-10)
    lo, hi = np.percentile(db[hv], [10, 95]) if hv.any() else (0, 1)
    lvl = np.where(hv, np.clip(np.round((db - lo) / max(hi - lo, 3) * 99), 0, 99), -1).astype(int)
    # where it was heard: runs of at least 2 s
    cov, edges = [], np.flatnonzero(np.diff(np.r_[0, have.astype(int), 0]))
    for a, b in zip(edges[::2], edges[1::2]):
        if b - a >= 2 * FPS:
            cov.append([int(a * 1000 / FPS), int(b * 1000 / FPS)])
    return {"bpm": round(60 * FPS / P, 1), "beats": [int(b * 1000 / FPS) for b in beats],
            "s": s.tolist(), "lvl": lvl.tolist(), "cov": cov}
