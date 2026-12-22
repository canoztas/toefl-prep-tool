#!/usr/bin/env python
"""Local pronunciation assessment.

  python assess.py --manifest manifest.json   -> one JSON object on stdout
  python assess.py --check                    -> readiness probe

Method: the expected phoneme sequence (espeak-ng G2P of the reference text, or
of the ASR transcript when there is no reference) is force-aligned to the audio
with a phoneme CTC model (wav2vec2 + espeak phoneme vocabulary). Each phoneme
gets a goodness-of-pronunciation score from the model's posteriors inside its
aligned window; words aggregate their phonemes. Whisper supplies the transcript
and the evidence for omitted / inserted words. Pauses come from a voice
activity detector, pitch from an autocorrelation tracker.

Logs go to stderr. stdout carries exactly one JSON object.
"""
from __future__ import annotations

import argparse
import difflib
import json
import math
import os
import re
import subprocess
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.environ.get("PRONUNCIATION_MODELS_DIR") or os.path.join(HERE, "models")

PHONEME_MODEL = os.environ.get("PRONUNCIATION_PHONEME_MODEL") or "facebook/wav2vec2-lv-60-espeak-cv-ft"
ASR_MODEL_GPU = "large-v3-turbo"
ASR_MODEL_CPU = "small.en"

SR = 16000
FRAME_SEC = 0.02  # wav2vec2 output stride

# ---- calibration (see README: tuned on clean TTS speech, not on human-rated data) ----
# A phoneme's raw score q is the share of the model's non-blank posterior mass,
# inside the phoneme's aligned window, that falls on the expected phoneme or an
# accepted variant of it. Q_CURVE maps q to 0-100.
Q_CURVE = [(0.0, 0.0), (0.05, 20.0), (0.2, 45.0), (0.4, 65.0), (0.6, 80.0), (0.8, 92.0), (1.0, 100.0)]
MISPRONOUNCED_BELOW = 60.0   # word accuracy under this is flagged
OMITTED_BELOW = 45.0         # ...and counted as omitted when the ASR did not hear the word either
PAUSE_MIN_SEC = 0.25
LONG_PAUSE_SEC = 1.0
OVERALL_WEIGHTS = {"accuracy": 0.5, "fluency": 0.25, "prosody": 0.1, "completeness": 0.15}

# Phonemes the model may emit in place of the dictionary phoneme without it being
# an error: notational variants of the espeak inventory and ordinary American /
# British allophones (flapped t, reduced vowels, r-coloured vowels). Directional:
# expected phoneme -> what also counts. FULL counts in full, NEAR counts half.
FULL_VARIANTS = {
    "ə": "ɐ ʌ ᵻ ɜ ɪ", "ɐ": "ə ʌ ᵻ ɜ a", "ʌ": "ɐ ə ɜ", "ᵻ": "ɪ ə ɐ i", "ɪ": "ᵻ i ɪɹ", "i": "iː ɪ ᵻ", "iː": "i",
    "uː": "u", "ʊ": "u ʊɹ", "ɚ": "ɜː ɜ ə ɹ ɐ", "ɜː": "ɚ ɜ ɹ", "ɹ": "ɚ r ɻ ɛɹ ɪɹ ʊɹ ɔːɹ ɑːɹ oːɹ",
    "ɾ": "t d", "t": "ɾ ʔ th tʰ", "d": "ɾ", "p": "ph pʰ", "k": "kh kʰ",
    "ɑː": "ɑ ɔ ɒ a aː ɔː ɑːɹ", "ɔː": "ɔ ɑː ɒ oː ɑ o ɔːɹ oːɹ", "ɔ": "ɔː ɑː ɒ o oː ɑ ɔːɹ oːɹ",
    "oʊ": "o oː əʊ", "eɪ": "e eː", "ɛ": "e e̞ ɛɹ", "iə": "iː i ɪ ə ɪɹ", "æ": "a aː", "aɪ": "ai", "aʊ": "au", "ɔɪ": "oɪ",
    "l": "ɫ əl l̩", "əl": "l ɫ ə l̩", "n": "n̩",
    "ɔːɹ": "oːɹ ɔː oː ɹ ɔ ɚ", "oːɹ": "ɔːɹ ɔː oː ɹ ɔ ɚ", "ɑːɹ": "ɑː ɑ ɹ ɚ", "ɛɹ": "ɛ ɹ e eː ɚ",
    "ɪɹ": "ɪ iː i ɹ iə ɚ", "ʊɹ": "ʊ uː ɹ ɔːɹ oːɹ ɚ ɔː", "aɪɚ": "aɪ ɚ aɪə", "aɪə": "aɪ ə aɪɚ",
}
NEAR_VARIANTS = {
    "ɔː": "oʊ", "ɛ": "ə ɪ ᵻ", "s": "z", "z": "s", "d": "dʒ", "t": "tʃ", "oʊ": "ɔː", "ɔːɹ": "oʊ", "oːɹ": "oʊ", "ʊɹ": "oʊ", "ɑː": "aʊ oː ʌ", "æ": "ɑː", "ʌ": "a ɑː",
    "aʊ": "ɑː a", "uː": "ʊ ju",
}
# Vowel + r sequences espeak writes as two symbols but the model has one token for.
R_MERGE = {("ɔː", "ɹ"): "ɔːɹ", ("ɑː", "ɹ"): "ɑːɹ", ("ɛ", "ɹ"): "ɛɹ", ("ɪ", "ɹ"): "ɪɹ", ("ʊ", "ɹ"): "ʊɹ", ("oː", "ɹ"): "oːɹ"}
# Connected-speech forms for words espeak would otherwise give in citation form.
WEAK_FORMS = {"a": ["ɐ"], "an": ["ɐ", "n"], "the": ["ð", "ə"], "to": ["t", "ə"]}
# Function words are normally reduced in fluent speech (vowel quality changes, a
# segment drops), so they are scored leniently: any vowel counts for a vowel, and
# the weakest phoneme of the word is ignored.
FUNCTION_WORDS = set("""a an the to of for and or but at in on as is are was were be been am can could would
should will shall have has had do does did that than them him her his their your our you we he she it i me my us
from with some there we're you're they're i'm it's he's she's we'll i'll you'll they'll they this these those so
if by not""".split())
VOWEL_CHARS = set("aeiouyæɑɒɔəɚɛɜɪʊʌɐᵻøœɨʉɯɤ")

_real_stdout = None
DEBUG = bool(os.environ.get("PRONUNCIATION_DEBUG"))


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def emit(obj, code=0):
    data = json.dumps(obj, ensure_ascii=True)
    out = _real_stdout or sys.__stdout__
    out.write(data + "\n")
    out.flush()
    sys.exit(code)


def fatal(kind, message):
    emit({"error": {"kind": kind, "message": str(message)}}, 1)


def protect_stdout():
    """Keep stdout clean: libraries that print (even from native code) go to stderr."""
    global _real_stdout
    try:
        sys.stdout.flush()
        fd = os.dup(1)
        os.dup2(2, 1)
        _real_stdout = os.fdopen(fd, "w", encoding="utf-8", newline="\n")
        sys.stdout = sys.stderr
    except Exception:
        _real_stdout = sys.__stdout__


class ItemError(Exception):
    def __init__(self, kind, message):
        super().__init__(message)
        self.kind = kind
        self.message = message


# --------------------------------------------------------------------------- audio

def decode_audio(path):
    import numpy as np
    if not path or not os.path.isfile(path):
        raise ItemError("audio-not-found", f"audio file not found: {path}")
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-f", "f32le", "pipe:1"]
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    except FileNotFoundError:
        raise ItemError("ffmpeg-missing", "ffmpeg is not on PATH")
    except subprocess.TimeoutExpired:
        raise ItemError("audio-decode-failed", "ffmpeg timed out")
    if p.returncode != 0:
        raise ItemError("audio-decode-failed", p.stderr.decode("utf-8", "replace").strip()[-400:] or "ffmpeg failed")
    wav = np.frombuffer(p.stdout, dtype=np.float32).copy()
    if wav.size == 0:
        raise ItemError("audio-decode-failed", "the file contains no audio samples")
    return wav


# --------------------------------------------------------------------------- text

_WORD_RE = re.compile(r"[A-Za-z0-9\u00C0-\u024F]+(?:['\u2019\-][A-Za-z0-9\u00C0-\u024F]+)*")


def split_words(text):
    """-> list of (display word, ends_clause) ; ends_clause = punctuation follows the word."""
    out = []
    matches = list(_WORD_RE.finditer(text or ""))
    for i, m in enumerate(matches):
        nxt = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        between = text[m.end():nxt]
        out.append((m.group(0), bool(re.search(r"[.,;:!?\u2014\u2013()]", between)) or i + 1 == len(matches)))
    return out


def norm_word(w):
    return re.sub(r"[^a-z0-9']", "", w.lower().replace("\u2019", "'"))


class G2P:
    def __init__(self, vocab):
        import espeakng_loader
        from phonemizer.backend.espeak.wrapper import EspeakWrapper
        EspeakWrapper.set_library(espeakng_loader.get_library_path())
        if hasattr(EspeakWrapper, "set_data_path"):
            EspeakWrapper.set_data_path(espeakng_loader.get_data_path())
        else:
            os.environ["ESPEAK_DATA_PATH"] = espeakng_loader.get_data_path()
        import logging
        from phonemizer.backend import EspeakBackend
        from phonemizer.separator import Separator
        lg = logging.getLogger("phonemizer")
        lg.setLevel(logging.ERROR)
        self.backend = EspeakBackend("en-us", preserve_punctuation=False, with_stress=False,
                                     language_switch="remove-flags", words_mismatch="ignore", logger=lg)
        self.sep = Separator(phone=" ", word=" | ", syllable="")
        self.vocab = vocab
        self.max_tok = max(len(k) for k in vocab)

    def _to_vocab(self, phone):
        """Map one espeak phoneme to model tokens (greedy longest match for unknown symbols)."""
        if phone in self.vocab:
            return [phone]
        out, i = [], 0
        while i < len(phone):
            for n in range(min(self.max_tok, len(phone) - i), 0, -1):
                if phone[i:i + n] in self.vocab:
                    out.append(phone[i:i + n])
                    i += n
                    break
            else:
                i += 1
        return out

    def _parse(self, s):
        return [self._merge_r([t for ph in w.split() for t in self._to_vocab(ph)]) for w in s.split("|")]

    def _merge_r(self, toks):
        out, i = [], 0
        while i < len(toks):
            nxt = toks[i + 2] if i + 2 < len(toks) else None
            pair = (toks[i], toks[i + 1]) if i + 1 < len(toks) else None
            if pair in R_MERGE and R_MERGE[pair] in self.vocab and (nxt is None or not is_vowel(nxt)):
                out.append(R_MERGE[pair])
                i += 2
            elif pair == ("ɚ", "ɹ"):
                out.append("ɚ")
                i += 2
            else:
                out.append(toks[i])
                i += 1
        return out

    def _run(self, texts):
        outs = self.backend.phonemize(texts, separator=self.sep, strip=True)
        if DEBUG:
            for t, o in zip(texts, outs):
                log("[g2p]", ascii(t), "->", ascii(o))
        return outs

    def phonemize_words(self, words, clause_ends):
        """words -> list of phoneme lists, one per word. Clauses are phonemized in context
        (so 'the', 'a', 'to' get their connected-speech forms). Where espeak merges or
        splits words, the clause is halved and retried until words map one to one."""
        groups, cur = [], []
        for i, w in enumerate(words):
            cur.append(i)
            if clause_ends[i]:
                groups.append(cur)
                cur = []
        if cur:
            groups.append(cur)
        result = [None] * len(words)
        while groups:
            outs = self._run([" ".join(words[i] for i in g) for g in groups])
            nxt = []
            for g, o in zip(groups, outs):
                parsed = [p for p in self._parse(o) if p]
                if len(g) == 1:
                    weak = WEAK_FORMS.get(norm_word(words[g[0]]))
                    result[g[0]] = list(weak) if weak else self._merge_r([t for p in parsed for t in p])
                elif len(parsed) == len(g):
                    for i, p in zip(g, parsed):
                        result[i] = p
                else:
                    h = len(g) // 2
                    nxt += [g[:h], g[h:]]
            groups = nxt
        return result


# --------------------------------------------------------------------------- models

class Engine:
    def __init__(self, want_asr=True):
        t0 = time.time()
        os.makedirs(MODELS_DIR, exist_ok=True)
        os.environ.setdefault("HF_HOME", os.path.join(MODELS_DIR, "hf"))
        os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
        os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
        os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
        os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
        import numpy as np
        import torch
        self.np, self.torch = np, torch
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        if os.environ.get("PRONUNCIATION_DEVICE") in ("cpu", "cuda"):
            self.device = os.environ["PRONUNCIATION_DEVICE"]
        # ctranslate2 (faster-whisper) needs the CUDA 12 / cuDNN 9 DLLs; torch ships them.
        if os.name == "nt":
            lib = os.path.join(os.path.dirname(torch.__file__), "lib")
            if os.path.isdir(lib):
                try:
                    os.add_dll_directory(lib)
                except Exception:
                    pass
                os.environ["PATH"] = lib + os.pathsep + os.environ.get("PATH", "")

        from huggingface_hub import hf_hub_download
        from transformers import Wav2Vec2ForCTC

        def local_then_remote(fn):
            try:
                return fn(True)
            except Exception:
                log(f"[models] not cached yet, downloading into {MODELS_DIR} ...")
                return fn(False)

        cache = os.path.join(MODELS_DIR, "hf", "hub")
        vocab_path = local_then_remote(lambda loc: hf_hub_download(PHONEME_MODEL, "vocab.json", cache_dir=cache, local_files_only=loc))
        with open(vocab_path, encoding="utf-8") as f:
            self.vocab = json.load(f)
        self.id2tok = {v: k for k, v in self.vocab.items()}
        self.blank = self.vocab.get("<pad>", 0)
        self.special = {i for t, i in self.vocab.items() if t.startswith("<") or t == "|"}
        self.model = local_then_remote(lambda loc: Wav2Vec2ForCTC.from_pretrained(PHONEME_MODEL, cache_dir=cache, local_files_only=loc))
        self.model.to(self.device).eval()
        if self.device == "cuda":
            self.model.half()
        log(f"[models] phoneme model on {self.device} in {time.time() - t0:.1f}s")

        self.g2p = G2P({k for k in self.vocab if not (k.startswith("<") or k == "|")})

        # variant table: token id -> {token id: credit}
        self.variants = {}
        for table, weight in ((NEAR_VARIANTS, 0.5), (FULL_VARIANTS, 1.0)):
            for tok, alts in table.items():
                if tok in self.vocab:
                    d = self.variants.setdefault(self.vocab[tok], {})
                    for a in alts.split():
                        if a in self.vocab:
                            d[self.vocab[a]] = weight
        self.vowel_ids = [i for t, i in self.vocab.items() if i not in self.special and t[0] in VOWEL_CHARS]

        self.asr = None
        self.asr_name = None
        self.asr_device = None
        if want_asr:
            t1 = time.time()
            from faster_whisper import WhisperModel
            wdir = os.path.join(MODELS_DIR, "whisper")
            name = os.environ.get("PRONUNCIATION_ASR_MODEL") or (ASR_MODEL_GPU if self.device == "cuda" else ASR_MODEL_CPU)
            attempts = [(name, "cuda", "float16")] if self.device == "cuda" else []
            attempts.append((name if self.device != "cuda" else name, "cpu", "int8"))
            last = None
            for n, dev, ct in attempts:
                try:
                    self.asr = local_then_remote(lambda loc: WhisperModel(n, device=dev, compute_type=ct, download_root=wdir, local_files_only=loc))
                    self.asr_name, self.asr_device = n, dev
                    break
                except Exception as e:  # e.g. CUDA DLLs not loadable by ctranslate2
                    last = e
                    log(f"[models] whisper {n} on {dev} failed: {e}")
            if self.asr is None:
                raise RuntimeError(f"could not load the ASR model: {last}")
            log(f"[models] whisper {self.asr_name} on {self.asr_device} in {time.time() - t1:.1f}s")

    # ---- phoneme posteriors
    def posteriors(self, wav):
        """-> float32 numpy [T, V] of per-frame probabilities."""
        np, torch = self.np, self.torch
        x = (wav - wav.mean()) / (wav.std() + 1e-7)
        chunk, step, edge = 30 * SR, 28 * SR, 50  # 50 frames = 1 s
        outs = []
        with torch.inference_mode():
            if len(x) <= 75 * SR:
                pieces = [(x, 0, None)]
            else:
                pieces = []
                n = max(1, math.ceil((len(x) - chunk) / step) + 1)
                for c in range(n):
                    seg = x[c * step:c * step + chunk]
                    if len(seg) < 800:
                        break
                    pieces.append((seg, 0 if c == 0 else edge, None if c == n - 1 else edge + step // 320))
            for seg, a, b in pieces:
                t = torch.from_numpy(np.ascontiguousarray(seg)).to(self.device)[None]
                t = t.half() if self.device == "cuda" else t
                logits = self.model(t).logits[0].float()
                outs.append(torch.softmax(logits, dim=-1)[a:b])
            probs = torch.cat(outs, 0)
        return probs

    def transcribe(self, wav):
        """-> (text, [ {word,start,end,prob} ])"""
        segments, _info = self.asr.transcribe(
            wav, language="en", beam_size=5, temperature=0.0, word_timestamps=True,
            condition_on_previous_text=False, vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            initial_prompt="Umm, let me think like, hmm... Okay, here's what I'm, like, thinking. Uh, so, I- I mean, you know...",
        )
        words, texts = [], []
        for seg in segments:
            texts.append(seg.text.strip())
            for w in seg.words or []:
                tok = w.word.strip()
                if tok:
                    words.append({"word": tok, "start": float(w.start), "end": float(w.end), "prob": float(w.probability)})
        return " ".join(t for t in texts if t).strip(), words

    def speech_segments(self, wav):
        from faster_whisper.vad import VadOptions, get_speech_timestamps
        opts = VadOptions(min_silence_duration_ms=150, speech_pad_ms=20, min_speech_duration_ms=120)
        ts = get_speech_timestamps(wav, opts)
        return [(t["start"] / SR, t["end"] / SR) for t in ts]

    # ---- forced alignment + GOP
    def align(self, probs, word_phones, lenient=None, ignore=()):
        """word_phones: list of token lists. -> per word: (start_sec, end_sec, [(token, q)])"""
        np, torch = self.np, self.torch
        import torchaudio.functional as AF
        flat = [self.vocab[p] for ph in word_phones for p in ph]
        T = probs.shape[0]
        if not flat:
            raise ItemError("alignment-failed", "nothing to align")
        repeats = sum(1 for a, b in zip(flat, flat[1:]) if a == b)
        if T < len(flat) + repeats:
            raise ItemError("alignment-failed", "the recording is too short for the expected text")
        logp = torch.log(probs.clamp_min(1e-10)).cpu()
        path, _ = AF.forced_align(logp[None], torch.tensor([flat], dtype=torch.int32), blank=self.blank)
        path = path[0].tolist()
        spans = []  # (first frame, last frame) per token
        prev = self.blank
        for t, lab in enumerate(path):
            if lab != self.blank:
                if lab != prev:
                    spans.append([t, t])
                else:
                    spans[-1][1] = t
            prev = lab
        if len(spans) != len(flat):
            raise ItemError("alignment-failed", "forced alignment did not cover the expected phonemes")

        p = probs.cpu().numpy().copy()
        nonblank = np.ones(p.shape[1], dtype=bool)
        for i in self.special:
            nonblank[i] = False
        for s0, e0 in ignore:  # speech the ASR heard that is not in the text: not evidence against a neighbour
            p[max(0, int(s0 / FRAME_SEC)):int(e0 / FRAME_SEC) + 1] = 0.0
        qs = []
        soft = [bool(lenient and lenient[wi]) for wi, ph in enumerate(word_phones) for _ in ph]
        for i, tok in enumerate(flat):
            lo = spans[i - 1][1] + 1 if i > 0 else max(0, spans[i][0] - 8)
            hi = spans[i + 1][0] if i + 1 < len(spans) else min(T, spans[i][1] + 9)
            lo, hi = max(lo, spans[i][0] - 12), min(hi, spans[i][1] + 13)
            lo, hi = min(lo, spans[i][0]), max(hi, spans[i][1] + 1)
            credit = dict(self.variants.get(tok, {}))
            if soft[i] and is_vowel(self.id2tok[tok]):
                credit.update((v, 1.0) for v in self.vowel_ids)
            credit[tok] = 1.0
            ids = list(credit)
            mass = p[lo:hi].sum(axis=0)
            target = float((mass[ids] * np.array([credit[j] for j in ids])).sum())
            total = float(mass[nonblank].sum())
            # the neighbouring phonemes' own mass leaking into the window is not a competitor
            leak = set()
            for j in (i - 1, i + 1):
                if 0 <= j < len(flat):
                    leak.add(flat[j])
                    leak.update(v for v, wgt in self.variants.get(flat[j], {}).items() if wgt >= 1.0)
            total -= float(sum(mass[v] for v in leak if v not in credit))
            qs.append(min(1.0, target / max(total, 0.7)))
            if DEBUG and qs[-1] < 0.6:
                m = mass
                top = sorted(((float(m[j]), self.id2tok[j]) for j in range(len(m)) if nonblank[j]), reverse=True)[:4]
                log("[gop]", ascii(self.id2tok[tok]), f"q={qs[-1]:.2f} win={lo}-{hi} total={total:.2f}", ascii([(t, round(v, 2)) for v, t in top]))
        out, k = [], 0
        for wi, ph in enumerate(word_phones):
            if not ph:
                out.append((None, None, []))
                continue
            s, e = spans[k][0], spans[k + len(ph) - 1][1] + 1
            nxt = spans[k + len(ph)][0] if k + len(ph) < len(spans) else T
            e = min(nxt, e + 2)
            out.append((round(s * FRAME_SEC, 2), round(e * FRAME_SEC, 2), [(self.id2tok[flat[k + j]], qs[k + j]) for j in range(len(ph))]))
            k += len(ph)
        return out


def curve(x, pts):
    if x <= pts[0][0]:
        return pts[0][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return pts[-1][1]


def is_vowel(tok):
    return any(c in VOWEL_CHARS for c in tok)


# --------------------------------------------------------------------------- pitch

def pitch_track(np, wav, segments):
    """Autocorrelation F0 on speech frames. -> array of voiced F0 values (Hz)."""
    win, hop, nfft = 640, 160, 2048
    fmin, fmax = 65.0, 420.0
    if len(wav) < win + hop:
        return np.zeros(0)
    idx = []
    for s, e in segments:
        a, b = int(s * SR), int(e * SR) - win
        idx.extend(range(a, max(a, b), hop))
    if not idx:
        return np.zeros(0)
    idx = np.array([i for i in idx if i + win <= len(wav)], dtype=np.int64)
    if idx.size == 0:
        return np.zeros(0)
    frames = wav[idx[:, None] + np.arange(win)[None, :]].astype(np.float64)
    frames = frames - frames.mean(axis=1, keepdims=True)
    energy = np.sqrt((frames ** 2).mean(axis=1))
    w = np.hanning(win)
    spec = np.fft.rfft(frames * w, nfft, axis=1)
    ac = np.fft.irfft(np.abs(spec) ** 2, nfft, axis=1)[:, :win]
    wac = np.fft.irfft(np.abs(np.fft.rfft(w, nfft)) ** 2, nfft)[:win]
    ac = ac / (ac[:, :1] + 1e-12) / (wac / wac[0] + 1e-12)
    lo, hi = int(SR / fmax), int(SR / fmin)
    seg = ac[:, lo:hi]
    # prefer shorter lags a little, to avoid octave-down errors
    seg_b = seg - 0.06 * np.log2(np.arange(lo, hi) / lo)[None, :]
    k = seg_b.argmax(axis=1)
    peak = seg[np.arange(len(k)), k]
    thr = max(0.004, 0.08 * np.percentile(energy, 95))
    voiced = (peak > 0.5) & (energy > thr)
    f0 = SR / (k + lo).astype(np.float64)
    # keep only frames that continue a neighbour's pitch (drops fricative / creak glitches)
    lf = np.log2(f0)
    near_prev = np.zeros(len(f0), dtype=bool)
    near_prev[1:] = voiced[:-1] & (np.abs(lf[1:] - lf[:-1]) < 0.2)
    near_next = np.zeros(len(f0), dtype=bool)
    near_next[:-1] = near_prev[1:]
    f0 = f0[voiced & (near_prev | near_next)]
    if f0.size < 5:
        return f0
    med = np.median(f0)
    return f0[(f0 > med / 1.9) & (f0 < med * 1.9)]


# --------------------------------------------------------------------------- one item

def assess_item(eng, item, want_transcript):
    np = eng.np
    t0 = time.time()
    wav = decode_audio(item.get("audioPath"))
    duration = len(wav) / SR
    reference = (item.get("reference") or "").strip()
    if duration < 0.3 or float(np.abs(wav).max()) < 1e-4:
        raise ItemError("no-speech", "the recording is silent")
    segments = eng.speech_segments(wav)
    if not segments:
        raise ItemError("no-speech", "no speech was detected in the recording")

    transcript, hyp = eng.transcribe(wav)
    hyp_words = [(h, n) for h in hyp for n in [norm_word(h["word"])] if n]
    if not reference and not hyp_words:
        raise ItemError("no-speech", "no words were recognised in the recording")

    if reference:
        ref = split_words(reference)
    else:
        ref = [(h["word"].strip(" \"'"), bool(re.search(r"[.,;:!?]$", h["word"].strip()))) for h, _ in hyp_words]
        ref = [(re.sub(r"^[^\w]+|[^\w]+$", "", w), c) for w, c in ref]
    words = [w for w, _ in ref]
    clause_end = [c for _, c in ref]
    if not words:
        raise ItemError("bad-reference", "the reference text contains no words")

    phones = eng.g2p.phonemize_words(words, clause_end)
    probs = eng.posteriors(wav)

    # reference vs. what the ASR heard
    heard = ["equal"] * len(words)       # equal | replace | delete
    insertions = {}                      # ref index -> [hyp word dicts] inserted before it
    if reference:
        a = [norm_word(w) for w in words]
        b = [n for _, n in hyp_words]
        sm = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
        for op, i1, i2, j1, j2 in sm.get_opcodes():
            if op == "equal":
                continue
            if op == "insert":
                insertions.setdefault(i1, []).extend(h for h, _ in hyp_words[j1:j2])
                continue
            n_sub = min(i2 - i1, j2 - j1) if op == "replace" else 0
            for k in range(i1, i2):
                heard[k] = "replace" if k - i1 < n_sub else "delete"
            if op == "replace" and "".join(a[i1:i2]).replace("'", "") == "".join(b[j1:j2]).replace("'", ""):
                for k in range(i1, i2):  # same words, written differently ("anytime" / "any time")
                    heard[k] = "equal"
                continue
            if op == "replace" and j2 - j1 > n_sub:
                insertions.setdefault(i2, []).extend(h for h, _ in hyp_words[j1 + n_sub:j2])

    def run_alignment(active):
        al = eng.align(probs, [phones[i] if active[i] else [] for i in range(len(words))], lenient,
                       [(h["start"], h["end"]) for hs in insertions.values() for h in hs if h["prob"] >= 0.5])
        res = []
        for i, (s, e, ph) in enumerate(al):
            scored = [(tok, curve(q, Q_CURVE)) for tok, q in ph]
            acc = None
            if scored:
                vals = sorted(v for _, v in scored)
                if lenient[i]:
                    vals = vals[1:] if len(vals) > 1 else vals
                    acc = sum(vals) / len(vals)
                else:  # one clearly wrong sound should show in the word, not be averaged away
                    acc = 0.6 * sum(vals) / len(vals) + 0.4 * vals[0]
            res.append((s, e, scored, acc))
        return res

    lenient = [norm_word(w) in FUNCTION_WORDS for w in words]
    active = [bool(p) for p in phones]
    res = run_alignment(active)
    omitted = [reference and heard[i] == "delete" and res[i][3] is not None and res[i][3] < OMITTED_BELOW for i in range(len(words))]
    if any(omitted) and not all(o or not a for o, a in zip(omitted, active)):
        active = [a and not o for a, o in zip(active, omitted)]
        res = run_alignment(active)

    out_words, accs, syllables = [], [], 0
    timeline = []  # (start, end, clause_end) of spoken words
    for i, w in enumerate(words):
        for h in insertions.get(i, []):
            if h["prob"] >= 0.5:
                out_words.append({"word": re.sub(r"^[^\w]+|[^\w]+$", "", h["word"]), "start": round(h["start"], 2), "end": round(h["end"], 2),
                                  "accuracy": None, "errorType": "insertion", "phonemes": []})
        s, e, scored, acc = res[i]
        if omitted[i]:
            out_words.append({"word": w, "start": None, "end": None, "accuracy": 0, "errorType": "omission", "phonemes": []})
            continue
        if acc is None:  # nothing pronounceable (e.g. a bare symbol)
            continue
        err = "mispronunciation" if acc < MISPRONOUNCED_BELOW else "none"
        accs.append(acc)
        syllables += max(1, sum(1 for tok, _ in scored if is_vowel(tok)))
        timeline.append((s, e, clause_end[i]))
        out_words.append({"word": w, "start": s, "end": e, "accuracy": round(acc), "errorType": err,
                          "phonemes": [{"phoneme": tok, "accuracy": round(v)} for tok, v in scored]})
    for h in insertions.get(len(words), []):
        if h["prob"] >= 0.5:
            out_words.append({"word": re.sub(r"^[^\w]+|[^\w]+$", "", h["word"]), "start": round(h["start"], 2), "end": round(h["end"], 2),
                              "accuracy": None, "errorType": "insertion", "phonemes": []})
    if not accs:
        raise ItemError("no-speech", "none of the expected words were found in the recording")

    n_ref = sum(1 for p in phones if p)
    n_spoken = len(accs)
    n_inserted = sum(1 for w in out_words if w["errorType"] == "insertion")
    accuracy = sum(accs) / len(accs)
    completeness = 100.0 * n_spoken / n_ref if reference else None

    # ---- pace and pauses (from the voice activity detector)
    first, last = segments[0][0], segments[-1][1]
    span = max(last - first, 1e-3)
    speech_sec = sum(e - s for s, e in segments)
    pauses = [(a[1], b[0]) for a, b in zip(segments, segments[1:]) if b[0] - a[1] >= PAUSE_MIN_SEC]
    mid_clause, long_pauses = 0, []
    for ps, pe in pauses:
        mid = (ps + pe) / 2
        before = [t for t in timeline if t[0] is not None and t[0] < mid]
        at_boundary = bool(before) and before[-1][2]
        if not at_boundary:
            mid_clause += 1
        if pe - ps >= LONG_PAUSE_SEC:
            long_pauses.append({"start": round(ps, 2), "end": round(pe, 2)})
    fillers = sum(1 for h, n in hyp_words if n in ("um", "uh", "uhm", "umm", "er", "erm", "hmm", "mm"))
    n_words_said = n_spoken + n_inserted
    wpm = 60.0 * n_words_said / span
    art_rate = syllables / max(speech_sec, 1e-3)
    speech_rate = syllables / span
    rate_part = curve(speech_rate, [(0.8, 20.0), (1.5, 45.0), (2.2, 68.0), (2.8, 85.0), (3.3, 96.0), (3.8, 100.0), (6.0, 100.0), (7.5, 85.0)])
    per20 = 20.0 / max(n_words_said, 5)
    penalty = 5.0 * mid_clause * per20 + 6.0 * len(long_pauses) * per20 + 3.0 * fillers * per20
    pause_ratio = sum(pe - ps for ps, pe in pauses) / span
    penalty += max(0.0, pause_ratio - 0.25) * 80.0
    fluency = max(0.0, min(100.0, rate_part - min(penalty, 45.0)))

    # ---- pitch
    f0 = pitch_track(np, wav, segments)
    pitch, prosody = None, None
    if f0.size >= 30:
        p5, p50, p95 = np.percentile(f0, [5, 50, 95])
        rng = 12.0 * math.log2(p95 / p5)
        pitch = {"medianHz": round(float(p50), 1), "rangeSemitones": round(rng, 1)}
        prosody = curve(rng, [(0.0, 10.0), (2.0, 35.0), (4.0, 60.0), (6.0, 80.0), (8.0, 92.0), (10.0, 100.0)])

    parts = {"accuracy": accuracy, "fluency": fluency, "prosody": prosody, "completeness": completeness}
    wsum = sum(OVERALL_WEIGHTS[k] for k, v in parts.items() if v is not None)
    overall = sum(OVERALL_WEIGHTS[k] * v for k, v in parts.items() if v is not None) / wsum

    log(f"[item {item.get('id')}] {duration:.1f}s audio, {n_spoken} words, {time.time() - t0:.1f}s")
    r = lambda v: None if v is None else int(round(v))
    return {
        "id": item.get("id"),
        "transcript": transcript if (want_transcript or not reference) else None,
        "scores": {"accuracy": r(accuracy), "fluency": r(fluency), "prosody": r(prosody), "completeness": r(completeness), "overall": r(overall)},
        "words": out_words,
        "pace": {"durationSec": round(duration, 2), "speechSec": round(speech_sec, 2), "wordsPerMinute": round(wpm),
                 "articulationRate": round(art_rate, 2), "pauseCount": len(pauses), "longPauses": long_pauses},
        "pitch": pitch,
        "error": None,
    }


def empty_item(item_id, kind, message):
    return {"id": item_id, "transcript": None,
            "scores": {"accuracy": None, "fluency": None, "prosody": None, "completeness": None, "overall": None},
            "words": [], "pace": None, "pitch": None, "error": {"kind": kind, "message": message}}


# --------------------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description="Local pronunciation assessment")
    ap.add_argument("--manifest")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    protect_stdout()

    if args.check:
        try:
            import torch
            emit({"ok": True, "device": "cuda" if torch.cuda.is_available() else "cpu", "torch": torch.__version__})
        except SystemExit:
            raise
        except Exception as e:
            fatal("missing-dependency", e)

    if not args.manifest:
        fatal("bad-manifest", "pass --manifest <path.json> or --check")
    try:
        with open(args.manifest, encoding="utf-8-sig") as f:
            manifest = json.load(f)
        items = manifest["items"]
        if not isinstance(items, list):
            raise ValueError("items must be an array")
    except Exception as e:
        fatal("bad-manifest", f"could not read the manifest: {e}")
    want_transcript = bool(manifest.get("transcribe"))

    t0 = time.time()
    try:
        eng = Engine()
    except ImportError as e:
        log(traceback.format_exc())
        fatal("missing-dependency", f"{e} (run setup.ps1)")
    except Exception as e:
        log(traceback.format_exc())
        fatal("model-load-failed", e)

    results = []
    for n, item in enumerate(items):
        item_id = item.get("id") if isinstance(item, dict) else None
        try:
            if not isinstance(item, dict):
                raise ItemError("bad-manifest", "each item must be an object")
            results.append(assess_item(eng, item, want_transcript))
        except ItemError as e:
            log(f"[item {item_id}] {e.kind}: {e.message}")
            results.append(empty_item(item_id, e.kind, e.message))
        except Exception as e:
            log(traceback.format_exc())
            results.append(empty_item(item_id, "internal", f"{type(e).__name__}: {e}"))
    log(f"[done] {len(items)} item(s) in {time.time() - t0:.1f}s")
    emit({"engine": "local",
          "models": {"asr": f"faster-whisper/{eng.asr_name}", "phoneme": PHONEME_MODEL},
          "device": eng.device, "items": results})


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException as e:  # never leave stdout without a JSON object
        log(traceback.format_exc())
        fatal("internal", f"{type(e).__name__}: {e}")
