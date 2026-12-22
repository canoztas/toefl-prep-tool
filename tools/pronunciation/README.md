# Local pronunciation assessment

A command-line tool that scores English pronunciation from a recording, on this
machine, with no API key. It listens to the audio itself: the score does not come
from a transcript.

## What it measures

- **Accuracy**, per phoneme, per word and overall. The expected phonemes (from the
  reference text, or from the tool's own transcript when there is no reference) are
  force-aligned to the audio with a phoneme recognition model. Each phoneme is scored
  by how much of the model's belief, in that stretch of audio, falls on the expected
  sound. A word under 60 is flagged `mispronunciation`.
- **Completeness** (only with a reference): the share of reference words that were
  spoken. Words left out are `omission`; extra words are `insertion`.
- **Fluency**: speech rate, pauses in the middle of a clause, long pauses, fillers.
- **Prosody**: pitch range only (flat, monotone speech scores low).
- **Pace and pitch** figures: duration, speaking time, words per minute, articulation
  rate (syllables per second of speech), pauses of 0.25 s or more, pauses of 1 s or
  more, median pitch and pitch range.
- **Transcript** (Whisper), when asked for or when there is no reference.

## Install

Needs Python 3.10 to 3.12 and `ffmpeg` on PATH. Everything else is installed with pip.

Windows (NVIDIA GPU):

    powershell -ExecutionPolicy Bypass -File setup.ps1

Without an NVIDIA GPU add `-Cpu`. The script creates `.venv`, installs torch and
torchaudio 2.11.0 from the PyTorch CUDA 12.8 index (RTX 50-series cards need cu128
or newer) and the rest from PyPI.

macOS / Linux:

    python3 -m venv .venv
    .venv/bin/pip install torch==2.11.0 torchaudio==2.11.0 --index-url https://download.pytorch.org/whl/cu128
    .venv/bin/pip install -r requirements.txt
    .venv/bin/python assess.py --check

On macOS, or Linux without an NVIDIA GPU, drop the `--index-url` part (macOS) or use
`https://download.pytorch.org/whl/cpu`. Only the Windows + CUDA path has been tested.

The models download on the first run (about 2.9 GB needed, 4 GB as downloaded) into
`models/` in this folder. After that the tool runs offline.

## Run

    .venv/Scripts/python.exe assess.py --check
    .venv/Scripts/python.exe assess.py --manifest manifest.json

Manifest:

    {"transcribe": true,
     "items": [{"id": "item-1", "audioPath": "C:/abs/rec.webm", "reference": "The sentence to say."}]}

`reference` is optional. Audio can be anything ffmpeg reads (webm/opus, mp3, wav).
stdout carries exactly one JSON object; logs go to stderr. A fatal error prints
`{"error":{"kind","message"}}` and exits 1. A problem with one item sets that item's
`error` (`audio-not-found`, `audio-decode-failed`, `no-speech`, `alignment-failed`,
`bad-reference`, `internal`) and the other items are still scored.

Environment variables: `PRONUNCIATION_MODELS_DIR` (model cache), `PRONUNCIATION_DEVICE`
(`cpu` or `cuda`), `PRONUNCIATION_ASR_MODEL` (a faster-whisper model name; default
`large-v3-turbo` on GPU, `small.en` on CPU), `PRONUNCIATION_DEBUG=1` (what the model
heard for each low-scoring phoneme, on stderr).

## What the numbers mean, and their limits

All scores are 0 to 100, higher is better. `overall` is a weighted mean: accuracy 50%,
fluency 25%, completeness 15%, prosody 10%, over the parts that exist.

This is not a validated assessor. Read it as evidence, not as a grade.

- The scale was tuned on clean, native-like synthetic speech (the app's own TTS clips),
  which scores about 93 to 96 for accuracy. It was not calibrated against human raters
  or against recordings of learners, so the distance between, say, 70 and 80 has no
  proven meaning.
- Expected pronunciation is General American from espeak-ng. Common American and
  British variants are accepted, but an unusual yet correct pronunciation can be
  marked down. On native-like clips about one word in a hundred is flagged wrongly
  (for example "temporary" said with three syllables).
- Function words (the, to, for, your, ...) are scored leniently because they are
  reduced in fluent speech, so an error in one is easily missed.
- Similar back vowels and s/z are only partly distinguished, and stress placement and
  intonation patterns are not assessed at all. Prosody is pitch range and nothing more.
- Without a reference the tool scores against its own transcript. If Whisper hears
  a different word than the one intended, that word is scored as what Whisper wrote.
- Whisper tends to tidy speech; the tool prompts it to keep fillers such as "um", but
  some disfluencies are still dropped from the transcript.
- Noise, a poor microphone, clipping or a second voice lower the scores.

## Models, libraries and licences

| Part | What | Licence |
| --- | --- | --- |
| Phoneme model | `facebook/wav2vec2-lv-60-espeak-cv-ft` | Apache-2.0 |
| Speech recognition | Whisper `large-v3-turbo` (OpenAI), CTranslate2 conversion `mobiuslabsgmbh/faster-whisper-large-v3-turbo` | MIT |
| Voice activity | Silero VAD (bundled with faster-whisper) | MIT |
| faster-whisper, CTranslate2 | ASR runtime | MIT |
| PyTorch, torchaudio | model runtime, forced alignment | BSD-3-Clause / BSD-2-Clause |
| transformers, huggingface_hub | model loading | Apache-2.0 |
| espeak-ng (through `espeakng-loader`) | text to phonemes | **GPL-3.0-or-later** |
| phonemizer-fork | espeak-ng wrapper | **GPL-3.0** |
| NumPy | arrays, pitch tracker | BSD-3-Clause |
| ffmpeg (external, on PATH) | audio decoding | LGPL/GPL, depending on the build |

espeak-ng and phonemizer-fork are GPL. They are installed by pip into the venv and
loaded by this script; nothing from them is copied into this repository. Anyone who
redistributes a bundle that contains them must meet the GPL's terms.
