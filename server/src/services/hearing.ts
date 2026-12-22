import fs from "node:fs";
import { z } from "zod";
import {
  DeliveryReportSchema,
  type DeliveryReport,
  type EarsResult,
  type PronunciationReport,
} from "@toefl-prep/shared";
import { getAppSettings } from "./appSettings.js";
import { composeEarsPrompt, EarsError, hearRecording as geminiHearRecording, type EarsFailureKind } from "./ears.js";
import { assessWithAzure, AzureEngineError } from "./pronunciation/azureEngine.js";
import {
  LocalEngineError,
  runLocalAssessment,
  type LocalAssessmentItem,
} from "./pronunciation/localEngine.js";
import { toProviderJsonSchema } from "./reasoning/jsonSchema.js";
import { runCliText as realRunCliText } from "./reasoning/router.js";

// What turns a stored recording into its transcript and Delivery Report, as the Settings page has
// it: Gemini over HTTP (the original Ears), the Antigravity CLI listening to the file, or the local
// engine. Whichever it is, a pronunciation engine that is switched on then measures the same
// recording and its figures join the Delivery Report, so the Judges, the Arbiter and the review all
// see them. A pronunciation failure never fails the transcription: the report simply has none.

export type HearInput = {
  audioPath: string;
  mimeType: "audio/webm" | "audio/mpeg";
  context?: string;
  /**
   * The words the speaker was asked to say (a Listen and Repeat sentence). Only a pronunciation
   * engine sees it: a transcriber that knew the target would "correct" the transcript toward it.
   */
  reference?: string;
  /** False for a caller that only wants the words (Drill Lab reps): no pronunciation engine runs. */
  measurePronunciation?: boolean;
  signal?: AbortSignal;
};

export type HearDeps = {
  hearWithGemini?: typeof geminiHearRecording;
  runCliText?: typeof realRunCliText;
  runLocal?: typeof runLocalAssessment;
  assessAzure?: typeof assessWithAzure;
};

// What the Antigravity CLI is asked for: Ears' result without the measured part, which no model writes.
const HeardSchema = z.object({
  transcript: z.string(),
  deliveryReport: DeliveryReportSchema.omit({ pronunciation: true }),
});

const CLI_FAILURE_KIND: Record<string, EarsFailureKind> = {
  authentication: "authentication",
  quota: "rate-limit",
  "rate-limit": "rate-limit",
  timeout: "timeout",
  "invalid-output": "invalid-output",
  "missing-cli": "configuration",
  configuration: "configuration",
  provider: "provider",
  application: "provider",
};

const SAFE_MESSAGE: Record<EarsFailureKind, string> = {
  network: "network unavailable",
  timeout: "transcription timed out",
  "rate-limit": "the transcriber is rate limited or out of quota",
  provider: "the transcriber is unavailable",
  "invalid-output": "the transcriber returned an unreadable result",
  authentication: "the transcriber is not signed in",
  configuration: "the transcriber is not set up on this machine",
  "unsupported-audio": "the transcriber could not process this recording's audio",
};

function earsError(kind: EarsFailureKind, status: string): EarsError {
  return new EarsError(status, kind, SAFE_MESSAGE[kind]);
}

/** The mp3 written beside every stored webm; a CLI reads it more reliably than the browser's container. */
function listenablePath(audioPath: string): string {
  const mp3 = audioPath.replace(/\.webm$/i, ".mp3");
  return mp3 !== audioPath && fs.existsSync(mp3) ? mp3 : audioPath;
}

async function hearWithAgy(input: HearInput, runCliText: typeof realRunCliText): Promise<EarsResult> {
  const source = listenablePath(input.audioPath);
  const name = source.toLowerCase().endsWith(".mp3") ? "recording.mp3" : "recording.webm";
  const prompt = [
    composeEarsPrompt(input.context),
    `The recording is the audio file ${name} in your working directory. Read that file and listen to it; use no other tool and read no other file. If the file holds no speech at all, return an empty transcript.`,
  ].join("\n\n");
  let result;
  try {
    result = await runCliText("agy", {
      prompt,
      operation: "cli-ears",
      context: "ears",
      attachments: [{ name, path: source }],
      jsonSchema: toProviderJsonSchema(HeardSchema),
      parse: (value) => HeardSchema.parse(value),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch {
    throw earsError("provider", "agy");
  }
  if (result.ok) return result.value;
  input.signal?.throwIfAborted();
  const kind = CLI_FAILURE_KIND[result.attempts.at(-1)?.kind ?? "provider"] ?? "provider";
  throw earsError(kind, "agy");
}

function localEarsError(error: unknown): EarsError {
  if (error instanceof LocalEngineError) {
    if (error.kind === "not-installed") return earsError("configuration", "local");
    if (error.kind === "timeout") return earsError("timeout", "local");
    if (error.kind === "invalid-output") return earsError("invalid-output", "local");
  }
  return earsError("provider", "local");
}

export function pronunciationFromLocal(item: LocalAssessmentItem): PronunciationReport | undefined {
  if (item.error || !item.scores || !item.words) return undefined;
  const { accuracy, overall } = item.scores;
  if (accuracy === null || overall === null) return undefined;
  return {
    engine: "local",
    accuracy,
    fluency: item.scores.fluency,
    prosody: item.scores.prosody,
    completeness: item.scores.completeness,
    overall,
    words: item.words.map((w) => ({
      word: w.word,
      accuracy: w.accuracy,
      errorType: w.errorType,
      ...(w.phonemes && w.phonemes.length > 0 ? { phonemes: w.phonemes } : {}),
    })),
  };
}

/** A Delivery Report written from what the local engine measured, in the words Ears would use. */
export function deliveryFromLocal(item: LocalAssessmentItem): Omit<DeliveryReport, "pronunciation"> {
  const pace = item.pace;
  const longest = pace?.longPauses.reduce((best, p) => Math.max(best, p.end - p.start), 0) ?? 0;
  const pauses = !pace
    ? "not measured"
    : pace.pauseCount === 0
      ? "no notable pauses"
      : pace.longPauses.length === 0
        ? `${pace.pauseCount} short pause${pace.pauseCount === 1 ? "" : "s"}, none long`
        : `${pace.pauseCount} pause${pace.pauseCount === 1 ? "" : "s"}; ${pace.longPauses.length} long (the longest ${longest.toFixed(1)} s, the first at ${pace.longPauses[0]!.start.toFixed(1)} s)`;
  const accuracy = item.scores?.accuracy ?? undefined;
  const intelligibility = accuracy === undefined
    ? "not measured"
    : `measured pronunciation accuracy ${Math.round(accuracy)}/100 (${accuracy >= 85 ? "clear" : accuracy >= 70 ? "mostly clear" : accuracy >= 50 ? "effortful to follow" : "hard to follow"})`;
  const intonation = item.pitch
    ? `pitch range ${item.pitch.rangeSemitones.toFixed(1)} semitones around ${Math.round(item.pitch.medianHz)} Hz (${item.pitch.rangeSemitones < 4 ? "flat" : item.pitch.rangeSemitones < 9 ? "moderately varied" : "varied"})`
    : "not measured";
  return {
    paceWpm: pace?.wordsPerMinute ?? null,
    pauses,
    intelligibility,
    suspectedMispronunciations: (item.words ?? []).filter((w) => w.errorType === "mispronunciation").map((w) => w.word),
    intonation,
  };
}

async function measurePronunciation(
  engine: "local" | "azure",
  input: HearInput,
  transcript: string,
  deps: Required<Pick<HearDeps, "runLocal" | "assessAzure">>,
): Promise<PronunciationReport | undefined> {
  const reference = input.reference ?? transcript;
  try {
    if (engine === "azure") {
      return await deps.assessAzure({
        audioPath: listenablePath(input.audioPath),
        reference,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }
    const [item] = await deps.runLocal({
      items: [{ id: "item", audioPath: input.audioPath, reference }],
      transcribe: false,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return item ? pronunciationFromLocal(item) : undefined;
  } catch (error) {
    input.signal?.throwIfAborted();
    const why = error instanceof AzureEngineError ? String(error.status) : error instanceof LocalEngineError ? error.kind : "unexpected";
    console.warn(`[pronunciation] the ${engine} engine produced no measurement (${why}); the Response goes on without one.`);
    return undefined;
  }
}

/**
 * Transcribes one recording with the engine the Settings page names and, when a pronunciation
 * engine is on, adds its measurement to the Delivery Report. Throws EarsError exactly as Ears does.
 */
export async function hearRecording(input: HearInput, deps: HearDeps = {}): Promise<EarsResult> {
  const saved = getAppSettings();
  const settings = input.measurePronunciation === false ? { ...saved, pronunciation: "off" as const } : saved;
  const runLocal = deps.runLocal ?? runLocalAssessment;
  const assessAzure = deps.assessAzure ?? assessWithAzure;

  if (settings.transcription === "local") {
    let item: LocalAssessmentItem | undefined;
    try {
      [item] = await runLocal({
        items: [{ id: "item", audioPath: input.audioPath, ...(input.reference ? { reference: input.reference } : {}) }],
        transcribe: true,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      input.signal?.throwIfAborted();
      throw localEarsError(error);
    }
    if (!item) throw earsError("invalid-output", "local");
    if (item.error?.kind === "no-speech") {
      return { transcript: "", deliveryReport: { paceWpm: null, pauses: "no speech", intelligibility: "no speech", suspectedMispronunciations: [], intonation: "no speech" } };
    }
    if (item.error || typeof item.transcript !== "string") throw earsError("unsupported-audio", "local");
    const delivery = deliveryFromLocal(item);
    if (item.transcript.trim() === "" || settings.pronunciation === "off") {
      return { transcript: item.transcript, deliveryReport: delivery };
    }
    // The same run already measured the recording; Azure, when chosen, measures it again its own way.
    const pronunciation = settings.pronunciation === "local"
      ? pronunciationFromLocal(item)
      : await measurePronunciation("azure", input, item.transcript, { runLocal, assessAzure });
    return { transcript: item.transcript, deliveryReport: { ...delivery, ...(pronunciation ? { pronunciation } : {}) } };
  }

  const heard = settings.transcription === "agy"
    ? await hearWithAgy(input, deps.runCliText ?? realRunCliText)
    : await (deps.hearWithGemini ?? geminiHearRecording)({
        audioPath: input.audioPath,
        mimeType: input.mimeType,
        ...(input.context ? { context: input.context } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
  if (settings.pronunciation === "off" || heard.transcript.trim() === "") return heard;
  const pronunciation = await measurePronunciation(settings.pronunciation, input, heard.transcript, { runLocal, assessAzure });
  return pronunciation ? { transcript: heard.transcript, deliveryReport: { ...heard.deliveryReport, pronunciation } } : heard;
}
