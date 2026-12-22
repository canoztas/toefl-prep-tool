import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PronunciationReport } from "@toefl-prep/shared";
import { config } from "../../lib/config.js";
import { probeDurationSec } from "../transcode.js";

// Azure Speech pronunciation assessment over the short-audio REST API. One request takes at most
// 30 seconds of audio, so a longer recording is cut into equal parts, each assessed on its own
// without a reference text (Azure's unscripted mode), and the parts' figures are combined by word
// count. A recording that fits in one request is assessed against the expected words.

const MAX_SEGMENT_SEC = 28;

export class AzureEngineError extends Error {
  constructor(public readonly status: number | "config" | "audio" | "invalid-output") {
    super(`azure pronunciation assessment failed (${status})`);
    this.name = "AzureEngineError";
  }
}

type AzureWord = {
  Word?: string;
  AccuracyScore?: number;
  ErrorType?: string;
  Phonemes?: Array<{ Phoneme?: string; AccuracyScore?: number; PronunciationAssessment?: { AccuracyScore?: number } }>;
  PronunciationAssessment?: { AccuracyScore?: number; ErrorType?: string };
};
type AzureNBest = {
  AccuracyScore?: number; FluencyScore?: number; ProsodyScore?: number; CompletenessScore?: number; PronScore?: number;
  PronunciationAssessment?: { AccuracyScore?: number; FluencyScore?: number; ProsodyScore?: number; CompletenessScore?: number; PronScore?: number };
  Words?: AzureWord[];
};
type AzureResponse = { RecognitionStatus?: string | number; NBest?: AzureNBest[] };

function endpoint(): string {
  if (!config.azureSpeechKey || !config.azureSpeechRegion) throw new AzureEngineError("config");
  return `https://${config.azureSpeechRegion}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed`;
}

function runFfmpeg(args: readonly string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
}

function errorType(value: string | undefined): PronunciationReport["words"][number]["errorType"] {
  const v = (value ?? "None").toLowerCase();
  if (v === "mispronunciation") return "mispronunciation";
  if (v === "omission") return "omission";
  if (v === "insertion") return "insertion";
  return "none";
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

async function assessSegment(
  wavPath: string,
  reference: string | undefined,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<AzureNBest | undefined> {
  const parameters = {
    ...(reference ? { ReferenceText: reference, EnableMiscue: true } : { ReferenceText: "" }),
    GradingSystem: "HundredMark",
    Granularity: "Phoneme",
    Dimension: "Comprehensive",
    EnableProsodyAssessment: true,
    PhonemeAlphabet: "IPA",
  };
  const response = await fetchImpl(endpoint(), {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": config.azureSpeechKey ?? "",
      "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000",
      Accept: "application/json",
      "Pronunciation-Assessment": Buffer.from(JSON.stringify(parameters), "utf8").toString("base64"),
    },
    body: await fs.promises.readFile(wavPath),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new AzureEngineError(response.status);
  let json: AzureResponse;
  try {
    json = (await response.json()) as AzureResponse;
  } catch {
    throw new AzureEngineError("invalid-output");
  }
  // A part with no speech in it (a long pause) is not an error: it simply adds no words.
  if (json.RecognitionStatus !== "Success" && json.RecognitionStatus !== 0) return undefined;
  return json.NBest?.[0];
}

/**
 * Measures one recording with Azure. `reference` is the text the speaker was expected to say; it is
 * used only when the recording fits in one request. Throws AzureEngineError; returns undefined when
 * Azure recognised no speech.
 */
export async function assessWithAzure(
  input: { audioPath: string; reference?: string; signal?: AbortSignal },
  fetchImpl: typeof fetch = fetch,
): Promise<PronunciationReport | undefined> {
  endpoint();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "toefl-azure-"));
  try {
    let durationSec: number;
    try {
      durationSec = await probeDurationSec(input.audioPath);
    } catch {
      throw new AzureEngineError("audio");
    }
    const parts = Math.max(1, Math.ceil(durationSec / MAX_SEGMENT_SEC));
    const partSec = durationSec / parts;
    const results: AzureNBest[] = [];
    for (let index = 0; index < parts; index += 1) {
      const wavPath = path.join(dir, `part-${index}.wav`);
      const code = await runFfmpeg([
        "-ss", (index * partSec).toFixed(3), "-t", partSec.toFixed(3), "-i", input.audioPath,
        "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath,
      ]);
      if (code !== 0) throw new AzureEngineError("audio");
      const best = await assessSegment(wavPath, parts === 1 ? input.reference : undefined, fetchImpl, input.signal);
      if (best) results.push(best);
    }
    if (results.length === 0) return undefined;

    const figure = (pick: (n: AzureNBest) => number | undefined): number | null => {
      let total = 0;
      let weight = 0;
      for (const result of results) {
        const value = pick(result);
        if (typeof value !== "number") continue;
        const w = Math.max(1, result.Words?.length ?? 1);
        total += value * w;
        weight += w;
      }
      return weight === 0 ? null : clamp(total / weight);
    };
    const accuracy = figure((n) => n.AccuracyScore ?? n.PronunciationAssessment?.AccuracyScore);
    if (accuracy === null) throw new AzureEngineError("invalid-output");
    const overall = figure((n) => n.PronScore ?? n.PronunciationAssessment?.PronScore) ?? accuracy;
    return {
      engine: "azure",
      accuracy,
      fluency: figure((n) => n.FluencyScore ?? n.PronunciationAssessment?.FluencyScore),
      prosody: figure((n) => n.ProsodyScore ?? n.PronunciationAssessment?.ProsodyScore),
      // Completeness is measured against a reference, which only a single-request run has.
      completeness: parts === 1 && input.reference
        ? figure((n) => n.CompletenessScore ?? n.PronunciationAssessment?.CompletenessScore)
        : null,
      overall,
      words: results.flatMap((result) => (result.Words ?? []).map((word) => {
        const wordAccuracy = word.AccuracyScore ?? word.PronunciationAssessment?.AccuracyScore;
        const phonemes = (word.Phonemes ?? []).flatMap((p) => {
          const value = p.AccuracyScore ?? p.PronunciationAssessment?.AccuracyScore;
          return typeof p.Phoneme === "string" && typeof value === "number" ? [{ phoneme: p.Phoneme, accuracy: clamp(value) }] : [];
        });
        return {
          word: word.Word ?? "",
          accuracy: typeof wordAccuracy === "number" ? clamp(wordAccuracy) : null,
          errorType: errorType(word.ErrorType ?? word.PronunciationAssessment?.ErrorType),
          ...(phonemes.length > 0 ? { phonemes } : {}),
        };
      })),
    };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
