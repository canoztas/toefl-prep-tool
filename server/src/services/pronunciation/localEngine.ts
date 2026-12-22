import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { config } from "../../lib/config.js";

// The local engine: tools/pronunciation/assess.py, a Python program that runs a speech recogniser
// and a phoneme model on this machine (on the GPU when there is one). The server only starts it,
// hands it a manifest and reads the one JSON object it prints; nothing leaves the machine.

const score = z.number().min(0).max(100);

const LocalItemSchema = z.object({
  id: z.string(),
  transcript: z.string().nullish(),
  // Every figure is null for an item that came back with an error.
  scores: z.object({
    accuracy: score.nullable(),
    fluency: score.nullable(),
    prosody: score.nullable(),
    completeness: score.nullable(),
    overall: score.nullable(),
  }).nullish(),
  words: z.array(z.object({
    word: z.string(),
    accuracy: score.nullable(),
    errorType: z.enum(["none", "mispronunciation", "omission", "insertion"]),
    phonemes: z.array(z.object({ phoneme: z.string(), accuracy: score })).nullish(),
  })).nullish(),
  pace: z.object({
    durationSec: z.number(),
    speechSec: z.number(),
    wordsPerMinute: z.number().nullable(),
    articulationRate: z.number().nullable(),
    pauseCount: z.number(),
    longPauses: z.array(z.object({ start: z.number(), end: z.number() })),
  }).nullish(),
  pitch: z.object({ medianHz: z.number(), rangeSemitones: z.number() }).nullish(),
  error: z.object({ kind: z.string(), message: z.string() }).nullish(),
});
export type LocalAssessmentItem = z.infer<typeof LocalItemSchema>;

const LocalOutputSchema = z.object({ items: z.array(LocalItemSchema) });
const LocalFailureSchema = z.object({ error: z.object({ kind: z.string(), message: z.string() }) });

export type LocalEngineFailureKind = "not-installed" | "timeout" | "failed" | "invalid-output";

/** Why a run produced nothing. `message` is fixed text, never the program's own output. */
export class LocalEngineError extends Error {
  constructor(public readonly kind: LocalEngineFailureKind, message: string) {
    super(message);
    this.name = "LocalEngineError";
  }
}

export type LocalManifestItem = { id: string; audioPath: string; reference?: string };

type RunResult = { code: number | null; stdout: string; timedOut: boolean; spawnFailed: boolean };

function runPython(args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    let timedOut = false;
    const child = spawn(config.pronunciationPython, args, {
      cwd: config.pronunciationToolDir,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const onAbort = () => child.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      // A report with phoneme arrays for a minute of speech is a few hundred kB.
      if (stdout.length < 16 * 1024 * 1024) stdout += chunk;
    });
    child.on("error", () => finish({ code: null, stdout, timedOut, spawnFailed: true }));
    child.on("close", (code) => finish({ code, stdout, timedOut, spawnFailed: false }));
  });
}

function lastJsonObject(stdout: string): unknown {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().startsWith("{"));
  const last = lines.at(-1);
  if (last === undefined) return undefined;
  try {
    return JSON.parse(last);
  } catch {
    return undefined;
  }
}

/** Whether the program and its Python environment are installed. Loads no model. */
export async function localEngineReady(timeoutMs = 20_000): Promise<{ ready: boolean; device?: string }> {
  if (!fs.existsSync(config.pronunciationPython) || !fs.existsSync(path.join(config.pronunciationToolDir, "assess.py"))) {
    return { ready: false };
  }
  const result = await runPython(["assess.py", "--check"], timeoutMs);
  const parsed = lastJsonObject(result.stdout);
  if (result.code !== 0 || typeof parsed !== "object" || parsed === null || (parsed as { ok?: unknown }).ok !== true) {
    return { ready: false };
  }
  const device = (parsed as { device?: unknown }).device;
  return { ready: true, ...(typeof device === "string" ? { device } : {}) };
}

/**
 * Runs the program over the given recordings in one process, so its models load once. With
 * `transcribe`, each item also comes back with a transcript. Throws LocalEngineError when the run
 * as a whole produced nothing; a single unreadable recording comes back as that item's `error`.
 */
export async function runLocalAssessment(
  input: { items: readonly LocalManifestItem[]; transcribe: boolean; signal?: AbortSignal; timeoutMs?: number },
): Promise<LocalAssessmentItem[]> {
  if (!fs.existsSync(config.pronunciationPython)) {
    throw new LocalEngineError("not-installed", "the local pronunciation engine is not installed (run tools/pronunciation/setup)");
  }
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "toefl-pron-"));
  try {
    const manifestPath = path.join(dir, "manifest.json");
    await fs.promises.writeFile(manifestPath, JSON.stringify({ transcribe: input.transcribe, items: input.items }), "utf8");
    const result = await runPython(
      ["assess.py", "--manifest", manifestPath],
      input.timeoutMs ?? config.pronunciationTimeoutMs,
      input.signal,
    );
    input.signal?.throwIfAborted();
    if (result.spawnFailed) throw new LocalEngineError("not-installed", "the local pronunciation engine could not be started");
    if (result.timedOut) throw new LocalEngineError("timeout", "the local pronunciation engine timed out");
    const parsed = lastJsonObject(result.stdout);
    const output = LocalOutputSchema.safeParse(parsed);
    if (output.success) return output.data.items;
    if (LocalFailureSchema.safeParse(parsed).success || result.code !== 0) {
      throw new LocalEngineError("failed", "the local pronunciation engine reported a failure");
    }
    throw new LocalEngineError("invalid-output", "the local pronunciation engine returned an unreadable result");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
