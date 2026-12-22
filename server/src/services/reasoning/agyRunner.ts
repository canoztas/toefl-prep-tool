import fs from "node:fs";
import path from "node:path";
import type { ReasoningFailureKind } from "@toefl-prep/shared";
import { config } from "../../lib/config.js";
import { extractJsonObject } from "../../lib/jsonExtract.js";
import type { ProviderResult } from "./contracts.js";
import { reportTranscript, type CliTranscript } from "../claudeRunner.js";
import {
  classifyFailureText,
  classifyProcessFailure,
  failureTranscriptResponse,
  privateTempFile,
  readBoundedOutput,
  sanitizedCliEnv,
  spawnBounded,
  withPrivateTempDir,
  writePrivateFile,
  type SpawnBoundedResult,
} from "./cliProcess.js";
import {
  createProviderDeadline,
  isProviderDeadlineExceeded,
  remainingDeadlineMs,
  runBeforeDeadline,
  throwIfDeadlineExpired,
  type ProviderDeadline,
} from "./deadline.js";

const DEFAULT_TIMEOUT_MS = 300_000;
const REPAIR_PREFIX =
  "Your previous output was invalid. Output ONLY JSON matching the schema.";

/** A file the call may read: copied into its working directory as `name`, which the prompt uses. */
export interface AgyAttachment {
  /** A bare file name (letters, digits, dot, dash, underscore); the prompt refers to the file by it. */
  readonly name: string;
  /** Where the file is now. */
  readonly path: string;
}

const ATTACHMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export interface RunAgyOptions<T> {
  /**
   * Recordings for the model to listen to. The CLI reads a file in its working directory with its
   * own file tool, which needs no approval, and hears audio that way.
   */
  readonly attachments?: readonly AgyAttachment[];
  readonly prompt: string;
  readonly jsonSchema: object;
  readonly parse: (value: unknown) => T;
  readonly timeoutMs?: number;
  readonly bin?: string;
  /** Unset: the CLI's own default model. */
  readonly model?: string;
  /** Unset: the CLI's own default effort. */
  readonly effort?: string;
  readonly deadline?: ProviderDeadline;
  readonly signal?: AbortSignal;
  /** See RunClaudeOptions.onTranscript: same channel, same contract. */
  readonly onTranscript?: (transcript: CliTranscript) => void;
}

function failure<T>(kind: ReasoningFailureKind): ProviderResult<T, "agy"> {
  return { ok: false, failure: { provider: "agy", kind, source: "call" } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The final `result` event of a `--output-format stream-json` run, or undefined when none parses. */
export function parseAgyResult(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let event: unknown;
    try {
      event = JSON.parse(lines[index] as string);
    } catch {
      continue;
    }
    if (isRecord(event) && event.event === "result" && isRecord(event.result)) {
      return event.result;
    }
  }
  return undefined;
}

/**
 * Why a failed `agy` run stopped. Its stream echoes nothing of the prompt, but a draft can still
 * mention a login or a quota, so only the error the CLI itself reports is read: the result event's
 * `error`, or failing one the last line of stderr.
 */
export function classifyAgyFailure(
  process: Pick<SpawnBoundedResult, "timedOut" | "spawnErrorCode" | "spawnErrorMessage" | "stderr" | "stderrTail">,
  result: Record<string, unknown> | undefined,
): ReasoningFailureKind {
  const processKind = classifyProcessFailure(process);
  if (processKind) return processKind;
  const reported = typeof result?.error === "string" ? result.error : undefined;
  const lastStderrLine = (process.stderrTail ?? process.stderr)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .at(-1) ?? "";
  const text = reported ?? lastStderrLine;
  if (/invalid model selection|not recognized as a known model/i.test(text)) return "configuration";
  return classifyFailureText(text) ?? "provider";
}

function parseValue<T>(
  result: Record<string, unknown>,
  parse: (value: unknown) => T,
): { ok: true; value: T } | { ok: false } {
  // `structured_output` is the CLI's own reading of the schema-bound answer; the response text is
  // the fallback for a build that leaves it out.
  const candidates: unknown[] = [];
  if (isRecord(result.structured_output)) candidates.push(result.structured_output);
  if (typeof result.response === "string") {
    const extracted = extractJsonObject(result.response);
    if (extracted.ok) candidates.push(extracted.value);
  }
  for (const candidate of candidates) {
    try {
      return { ok: true, value: parse(candidate) };
    } catch {
      // Try the next reading.
    }
  }
  return { ok: false };
}

/** One NDJSON user turn: the only way the CLI takes a prompt too long for a command line. */
function streamInput(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
}

/**
 * Runs one structured call on the Antigravity CLI (`agy`).
 *
 * Like Codex, the CLI has no tool allow-list this project can pin, so its isolation is the same:
 * an empty private working directory, a prompt that names no absolute path, the CLI's sandbox, and
 * no permission to approve a tool request (nothing here passes `--dangerously-skip-permissions`).
 * The skill text arrives packaged in the prompt, as it does for Codex.
 */
export async function runAgy<T>(
  options: RunAgyOptions<T>,
): Promise<ProviderResult<T, "agy">> {
  const deadline = options.deadline ?? createProviderDeadline(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    return await withPrivateTempDir("toefl-agy-", async (tempDir) => {
      const schemaPath = privateTempFile(tempDir, "schema.json");
      const stdoutPath = privateTempFile(tempDir, "stdout.ndjson");
      const serializedSchema = await runBeforeDeadline(deadline, () => JSON.stringify(options.jsonSchema));
      await runBeforeDeadline(deadline, () => writePrivateFile(schemaPath, serializedSchema));

      for (const attachment of options.attachments ?? []) {
        if (!ATTACHMENT_NAME.test(attachment.name)) throw new TypeError("An attachment needs a plain file name.");
        await runBeforeDeadline(deadline, () => fs.promises.copyFile(attachment.path, path.join(tempDir, attachment.name)));
      }

      const bin = options.bin ?? config.agyBin;
      const model = options.model ?? config.agyModel;
      const effort = options.effort ?? config.agyEffort;
      const args = [
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--json-schema",
        schemaPath,
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : []),
        "--disable-slash-commands",
        "--sandbox",
        // The prompt arrives on stdin; print mode still needs its flag, with an empty value.
        "--print=",
      ];

      let prompt = options.prompt;
      for (let attemptNumber = 0; attemptNumber < 2; attemptNumber += 1) {
        await runBeforeDeadline(deadline, () => writePrivateFile(stdoutPath, ""));
        const remainingMs = remainingDeadlineMs(deadline);
        if (remainingMs <= 0) return failure<T>("timeout");
        const attemptPrompt = prompt;
        const attemptStartedAtMs = Date.now();
        const processResult = await spawnBounded({
          bin,
          args,
          prompt: streamInput(prompt),
          cwd: tempDir,
          env: sanitizedCliEnv(),
          timeoutMs: remainingMs,
          stdoutFilePath: stdoutPath,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (processResult.structuredOutputOverflow) {
          // Oversize: no response text to report, as in the other runners.
          prompt = `${REPAIR_PREFIX}\n\nOriginal request:\n${options.prompt}`;
          continue;
        }
        // Read without the deadline on a failure: a timeout has already spent it, and the file is
        // local and size-capped.
        const output = processResult.ok
          ? await runBeforeDeadline(deadline, () => readBoundedOutput(stdoutPath))
          : await readBoundedOutput(stdoutPath);
        const result = output.ok ? parseAgyResult(output.text) : undefined;
        const responseText = typeof result?.response === "string" ? result.response : undefined;
        if (!processResult.ok || result?.status !== "SUCCESS") {
          const response = failureTranscriptResponse({
            stdout: responseText ?? (typeof result?.error === "string" ? result.error : processResult.stdoutTail),
            stderr: processResult.stderrTail,
          });
          reportTranscript(options.onTranscript, {
            prompt: attemptPrompt,
            ...(response === undefined ? {} : { response }),
            startedAtMs: attemptStartedAtMs,
            finishedAtMs: Date.now(),
          });
          return failure<T>(classifyAgyFailure(processResult, result));
        }
        reportTranscript(options.onTranscript, {
          prompt: attemptPrompt,
          ...(responseText === undefined ? {} : { response: responseText }),
          startedAtMs: attemptStartedAtMs,
          finishedAtMs: Date.now(),
        });
        const parsed = await runBeforeDeadline(deadline, () => parseValue(result, options.parse));
        if (parsed.ok) {
          throwIfDeadlineExpired(deadline);
          return { ok: true, value: parsed.value, provider: "agy" };
        }
        prompt = `${REPAIR_PREFIX}\n\nOriginal request:\n${options.prompt}`;
      }
      return failure<T>("invalid-output");
    }, deadline);
  } catch (error) {
    if (isProviderDeadlineExceeded(error)) return failure<T>("timeout");
    return failure<T>("application");
  }
}
