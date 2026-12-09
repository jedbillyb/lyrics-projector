"""Forced alignment of known lyric text to audio with Whisper (CTranslate2).

We already know the words (from the LRC file) and roughly where each line is, so instead of
transcribing we ask Whisper's cross-attention where each lyric token sits in the audio.
Runs in the venv from setup.sh (needs ctranslate2, tokenizers, numpy).
"""
import os

import numpy as np

SR = 16000
N_FFT = 400
HOP = 160
CHUNK_SAMPLES = 30 * SR          # Whisper always looks at 30 s
FRAMES_PER_SEC = 50              # encoder time resolution (20 ms)

DEFAULT_MODEL = os.path.expanduser("~/.local/share/lyrics-projector/models/base.en")


def _mel_filters(n_mels):
    """librosa.filters.mel(sr=16000, n_fft=400, n_mels=n) with Slaney scale + norm (what Whisper uses)."""
    f_sp, min_log_hz = 200.0 / 3, 1000.0
    min_log_mel, logstep = min_log_hz / f_sp, np.log(6.4) / 27.0

    def hz_to_mel(f):
        f = np.asarray(f, dtype=np.float64)
        return np.where(f >= min_log_hz, min_log_mel + np.log(np.maximum(f, min_log_hz) / min_log_hz) / logstep, f / f_sp)

    def mel_to_hz(m):
        m = np.asarray(m, dtype=np.float64)
        return np.where(m >= min_log_mel, min_log_hz * np.exp(logstep * (m - min_log_mel)), f_sp * m)

    fft_freqs = np.fft.rfftfreq(N_FFT, 1.0 / SR)
    mel_f = mel_to_hz(np.linspace(hz_to_mel(0.0), hz_to_mel(SR / 2), n_mels + 2))
    fdiff = np.diff(mel_f)
    ramps = np.subtract.outer(mel_f, fft_freqs)
    w = np.zeros((n_mels, len(fft_freqs)))
    for i in range(n_mels):
        w[i] = np.maximum(0, np.minimum(-ramps[i] / fdiff[i], ramps[i + 2] / fdiff[i + 1]))
    w *= (2.0 / (mel_f[2:n_mels + 2] - mel_f[:n_mels]))[:, None]
    return w.astype(np.float32)


def log_mel(audio, filters):
    """Whisper's log-mel spectrogram of up to 30 s of 16 kHz mono audio, zero-padded to 3000 frames."""
    x = np.zeros(CHUNK_SAMPLES, dtype=np.float32)
    x[:min(len(audio), CHUNK_SAMPLES)] = audio[:CHUNK_SAMPLES]
    x = np.pad(x, (N_FFT // 2, N_FFT // 2), mode="reflect")
    n = 1 + (len(x) - N_FFT) // HOP
    frames = np.lib.stride_tricks.as_strided(x, shape=(n, N_FFT), strides=(x.strides[0] * HOP, x.strides[0]))
    window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N_FFT) / N_FFT)).astype(np.float32)
    mag = (np.abs(np.fft.rfft(frames * window, axis=1)) ** 2).T[:, :-1]
    spec = np.log10(np.maximum(filters @ mag, 1e-10))
    spec = np.maximum(spec, spec.max() - 8.0)
    return ((spec + 4.0) / 4.0).astype(np.float32)


class Aligner:
    def __init__(self, model_dir=DEFAULT_MODEL, threads=4):
        import ctranslate2
        import tokenizers

        self._ct2 = ctranslate2
        self.model = ctranslate2.models.Whisper(model_dir, device="cpu", compute_type="int8", intra_threads=threads)
        self.tok = tokenizers.Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        self.filters = _mel_filters(self.model.n_mels)
        sot = self.tok.token_to_id("<|startoftranscript|>")
        if self.model.is_multilingual:
            self.start = [sot, self.tok.token_to_id("<|en|>"), self.tok.token_to_id("<|transcribe|>")]
        else:
            self.start = [sot]

    def align(self, audio, texts):
        """audio: float32 16 kHz mono (<= 30 s). texts: lyric lines sung (in order) inside it.

        Returns, per line, one (start_s, end_s, prob) per whitespace-separated word,
        in seconds from the start of `audio`. A line with no words returns [].
        """
        full, spans = "", []                       # spans[i] = [(a, b), ...] char range per word of line i
        for text in texts:
            words = []
            for w in text.split():
                full += " "
                words.append((len(full), len(full) + len(w)))
                full += w
            spans.append(words)
        if not full.strip():
            return [[] for _ in texts]

        enc = self.tok.encode(full, add_special_tokens=False)
        ids, offsets = enc.ids, enc.offsets
        feats = self._ct2.StorageView.from_array(log_mel(audio, self.filters)[None])
        num_frames = min(len(audio), CHUNK_SAMPLES) // HOP
        res = self.model.align(feats, self.start, [ids], [num_frames], median_filter_width=7)[0]

        pairs = np.array(res.alignments)
        text_idx, time_idx = pairs[:, 0], pairs[:, 1]
        jumps = np.pad(np.diff(text_idx), (1, 0), constant_values=1).astype(bool)
        jump_t = time_idx[jumps] / FRAMES_PER_SEC   # jump_t[k] = when token k starts; [len(ids)] = end
        probs = np.asarray(res.text_token_probs, dtype=np.float64)
        if len(jump_t) < len(ids) + 1:              # defensive: pad if DTW skipped the tail
            jump_t = np.pad(jump_t, (0, len(ids) + 1 - len(jump_t)), mode="edge")

        out = []
        for words in spans:
            line = []
            for a, b in words:
                toks = [k for k, (s, e) in enumerate(offsets) if s < b and e > a]
                if not toks:
                    prev = line[-1][1] if line else 0.0
                    line.append((prev, prev, 0.0))
                    continue
                start, end = float(jump_t[toks[0]]), float(jump_t[toks[-1] + 1])
                p = float(probs[toks].mean()) if len(probs) > max(toks) else 0.0
                line.append((start, max(end, start), p))
            out.append(line)
        return out
