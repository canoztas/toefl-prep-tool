import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type {
  ReasoningFailureKind,
  RubricSource,
  JudgeId,
  SetupCapability,
  SetupCliState,
  SetupPiece,
  SetupStatusVM,
} from "@toefl-prep/shared";
import { CLI_PROVIDERS, type CliProvider } from "../services/reasoning/contracts.js";
import type { PreflightOutcome, ProviderAvailabilitySnapshot } from "../services/reasoning/providerState.js";

// GET /api/setup-status — which optional pieces of this installation are present, and which
// capabilities each missing one turns off. Nothing here is required to boot: Reading and Listening
// practice runs with no key and no CLI. Every answer is a boolean or an enum; key values, model ids
// and paths never leave this module.
//
// POST /api/setup-status/recheck — the same answer after re-running what can change while the
// server is up. PATH lookups and rubric resolution are re-read on every request anyway; the recheck
// adds a fresh run of both CLIs' auth checks, which otherwise run once, at boot.

export type SetupSettings = {
  geminiApiKey: string | undefined;
  openaiApiKey: string | undefined;
  geminiJudgeModel: string;
  openaiJudgeModel: string;
  openaiTextPrimary: "codex" | "http";
  /** GENERATION_PROVIDERS and VERIFY_PROVIDERS, each in the order tried. */
  generationProviders: readonly CliProvider[];
  verifyProviders: readonly CliProvider[];
  /** The Settings page's scoring choices. Left out, they are the defaults a new machine has. */
  arbiterProviders?: readonly CliProvider[];
  judges?: readonly JudgeId[];
  transcription?: "gemini" | "agy" | "local";
  pronunciation?: "off" | "local" | "azure";
  /** Whether the local speech engine answered its readiness check. */
  localSpeechEngine?: boolean;
  /** Whether both AZURE_SPEECH_KEY and AZURE_SPEECH_REGION are set. */
  azureSpeech?: boolean;
};

type ResolvedSettings = Required<SetupSettings>;

function resolved(settings: SetupSettings): ResolvedSettings {
  return {
    arbiterProviders: ["claude", "codex"],
    judges: ["gemini", "openai"],
    transcription: "gemini",
    pronunciation: "off",
    localSpeechEngine: false,
    azureSpeech: false,
    ...settings,
  };
}

/**
 * A CLI auth check's outcome, and whether it is still the newest evidence about that CLI: `current`
 * stays true until the provider records a live call outcome after the check answered.
 */
export type RecordedPreflight = PreflightOutcome & { readonly current?: boolean };

export type SetupStatusDeps = {
  /** The reasoning router's live view of each CLI (providerState.snapshot). */
  providers: () => readonly ProviderAvailabilitySnapshot[];
  /** What each CLI's most recent auth check answered (createCliPreflightRecord). */
  preflight: () => Partial<Record<CliProvider, RecordedPreflight>>;
  settings: () => SetupSettings;
  /** Whether an executable of this name is on the server process's PATH. */
  onPath: (bin: string) => boolean;
  /** Which copy of the rubrics scoring reads (skillReferences.rubricsSource). */
  rubricsSource: () => RubricSource;
  /** Runs both CLIs' auth checks again; resolves once both outcomes are recorded. */
  recheckClis: () => Promise<void>;
};

/**
 * Keeps what each CLI's auth check answered, for the boot check and every recheck alike.
 *
 * The router's own availability cannot always say. A check that fails with a kind that opens no
 * circuit (a configuration error, say) leaves it reading "checking" for good. And a check that
 * succeeds never closes a circuit already open — only a real request's probe does — so after a
 * user logs in, the router keeps reporting the login failure until that probe runs. So each
 * outcome is stamped with the provider's activity version at the moment it was applied, and reads
 * as `current` until a live call outcome advances that version.
 *
 * `run` is single-flight: a recheck pressed while a check is already running joins it.
 */
export function createCliPreflightRecord(deps: {
  activityVersion: (provider: CliProvider) => number;
  /** Runs both checks, telling `onChecked` each outcome as it is applied (preflightProviders). */
  runChecks: (onChecked: (provider: CliProvider, outcome: PreflightOutcome) => void) => Promise<void>;
}) {
  const checks: Partial<Record<CliProvider, { outcome: PreflightOutcome; version: number }>> = {};
  const onChecked = (provider: CliProvider, outcome: PreflightOutcome) => {
    checks[provider] = { outcome, version: deps.activityVersion(provider) };
  };
  let inFlight: Promise<void> | undefined;
  return {
    run(): Promise<void> {
      inFlight ??= deps.runChecks(onChecked).finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    outcomes(): Partial<Record<CliProvider, RecordedPreflight>> {
      const recorded: Partial<Record<CliProvider, RecordedPreflight>> = {};
      for (const provider of CLI_PROVIDERS) {
        const check = checks[provider];
        if (check) recorded[provider] = { ...check.outcome, current: deps.activityVersion(provider) === check.version };
      }
      return recorded;
    },
  };
}

/** A PATH lookup without spawning: the same resolution `spawn("ffmpeg")` would make. */
export function isOnPath(
  bin: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const dirs = (env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  const extensions = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, bin + extension);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        // Not here, or not executable: keep looking.
      }
    }
  }
  return false;
}

const CAPABILITIES: readonly SetupCapability[] = [
  "reading-writing-generation",
  "speaking-listening-generation",
  "writing-scoring",
  "speaking-scoring",
  "speaking-uploads",
];

const PIECES: readonly SetupPiece[] = [
  "claude-cli",
  "codex-cli",
  "agy-cli",
  "gemini-api-key",
  "openai-api-key",
  "gemini-judge-model",
  "openai-judge-model",
  "ffmpeg",
  "ffprobe",
  "local-speech-engine",
  "azure-speech-key",
];

type Requirement = SetupPiece | { all: Requirement[] } | { any: Requirement[] };

// What each capability needs, read off the code paths that use each piece and the choices saved on
// the Settings page:
// - The Arbiter runs on its own provider list. Generation needs one provider of the writers' list
//   for plan and generate, and one of the Verifier's list.
// - Speaking and Listening audio is Gemini TTS, converted by ffmpeg and measured with ffprobe.
//   Scene images can fail without failing a Set, so the OpenAI key is not a generation requirement.
// - Scoring proceeds with one Judge of those chosen ("both judges failed" is the only Judge failure
//   that stops it). The OpenAI text Judge runs on Codex first unless OPENAI_TEXT_PRIMARY=http, then
//   on OpenAI HTTP with OPENAI_JUDGE_MODEL; its speaking Judge is audio over HTTP. The Claude and
//   Antigravity Judges are their CLIs.
// - Speaking scoring needs a transcript from whatever transcribes: Gemini (key and Judge model),
//   the Antigravity CLI, or the local speech engine. A pronunciation engine is never a requirement:
//   without its measurement a Response is still scored.
// - Every Speaking upload is transcoded by ffmpeg before it is stored; ffprobe only reads its
//   duration, and a failure there is tolerated.
const CLI_PIECE: Record<CliProvider, SetupPiece> = { claude: "claude-cli", codex: "codex-cli", agy: "agy-cli" };

function requirements(settings: ResolvedSettings): Record<SetupCapability, Requirement> {
  const { openaiTextPrimary } = settings;
  const arbiterCli: Requirement = { any: settings.arbiterProviders.map((provider) => CLI_PIECE[provider]) };
  const generationCli: Requirement = {
    all: [
      { any: settings.generationProviders.map((provider) => CLI_PIECE[provider]) },
      { any: settings.verifyProviders.map((provider) => CLI_PIECE[provider]) },
    ],
  };
  const geminiJudge: Requirement = { all: ["gemini-api-key", "gemini-judge-model"] };
  const openaiHttpJudge: Requirement = { all: ["openai-api-key", "openai-judge-model"] };
  const openaiTextJudge: Requirement = openaiTextPrimary === "codex" ? { any: ["codex-cli", openaiHttpJudge] } : openaiHttpJudge;
  const essayJudge: Record<JudgeId, Requirement> = {
    gemini: geminiJudge, openai: openaiTextJudge, claude: "claude-cli", agy: "agy-cli",
  };
  // The OpenAI speaking Judge listens over HTTP, and its Text Fallback is the text Judge.
  const speakingJudge: Record<JudgeId, Requirement> = {
    gemini: geminiJudge, openai: { any: ["openai-api-key", openaiTextJudge] }, claude: "claude-cli", agy: "agy-cli",
  };
  const transcriber: Requirement = settings.transcription === "gemini"
    ? geminiJudge
    : settings.transcription === "agy" ? "agy-cli" : "local-speech-engine";
  // A Judge that needs exactly what the transcriber needs is there whenever a transcript is, so
  // no other Judge's missing piece can be what turns Speaking scoring off.
  const judgeComesWithTranscriber =
    (settings.transcription === "gemini" && settings.judges.includes("gemini")) ||
    (settings.transcription === "agy" && settings.judges.includes("agy"));
  return {
    "reading-writing-generation": generationCli,
    "speaking-listening-generation": { all: [generationCli, "gemini-api-key", "ffmpeg", "ffprobe"] },
    "writing-scoring": { all: [arbiterCli, { any: settings.judges.map((judge) => essayJudge[judge]) }] },
    "speaking-scoring": {
      all: [
        arbiterCli,
        transcriber,
        ...(judgeComesWithTranscriber ? [] : [{ any: settings.judges.map((judge) => speakingJudge[judge]) }]),
        "ffmpeg",
      ],
    },
    "speaking-uploads": "ffmpeg",
  };
}

function satisfied(requirement: Requirement, present: (piece: SetupPiece) => boolean): boolean {
  if (typeof requirement === "string") return present(requirement);
  if ("all" in requirement) return requirement.all.every((r) => satisfied(r, present));
  return requirement.any.some((r) => satisfied(r, present));
}

/** The pieces that make an unsatisfied requirement fail: every failing branch of it. */
function blockers(requirement: Requirement, present: (piece: SetupPiece) => boolean): SetupPiece[] {
  if (satisfied(requirement, present)) return [];
  if (typeof requirement === "string") return [requirement];
  const children = "all" in requirement ? requirement.all : requirement.any;
  return children.flatMap((child) => blockers(child, present));
}

function cliStateForFailure(kind: ReasoningFailureKind | undefined): SetupCliState {
  if (kind === "missing-cli") return "not-installed";
  if (kind === "authentication") return "not-logged-in";
  return "unavailable";
}

// What an auth check can see for itself: whether the CLI is installed and whether it is logged in.
// A circuit opened for anything else (a quota, timeouts, provider errors) is not something a check
// that merely finds the CLI logged in can refute.
const CHECK_OBSERVABLE: ReadonlySet<ReasoningFailureKind | undefined> = new Set(["missing-cli", "authentication"]);

function cliState(
  provider: CliProvider,
  snapshot: readonly ProviderAvailabilitySnapshot[],
  preflight: Partial<Record<CliProvider, RecordedPreflight>>,
): SetupCliState {
  const live = snapshot.find((entry) => entry.provider === provider);
  const checked = preflight[provider];
  // A check with no live call outcome since it answered is the newest word on what it observes.
  if (checked?.current) {
    if (!checked.ok) return cliStateForFailure(checked.kind);
    if (live?.availability === "circuit-open" && !CHECK_OBSERVABLE.has(live.failureKind)) return "unavailable";
    return "ready";
  }
  if (live?.availability === "available") return "ready";
  if (live?.availability === "circuit-open") return cliStateForFailure(live.failureKind);
  if (!checked) return "checking";
  return checked.ok ? "ready" : cliStateForFailure(checked.kind);
}

const isSet = (value: string | undefined) => value !== undefined && value.trim().length > 0;

export function setupStatus(deps: SetupStatusDeps): SetupStatusVM {
  const settings = resolved(deps.settings());
  const snapshot = deps.providers();
  const preflight = deps.preflight();
  const claudeCli = cliState("claude", snapshot, preflight);
  const codexCli = cliState("codex", snapshot, preflight);
  const agyInUse =
    settings.generationProviders.includes("agy") || settings.verifyProviders.includes("agy") ||
    settings.arbiterProviders.includes("agy") || settings.judges.includes("agy") || settings.transcription === "agy";
  const localEngineInUse = settings.transcription === "local" || settings.pronunciation === "local";
  const agyCli = agyInUse ? cliState("agy", snapshot, preflight) : "not-configured";
  const pieces: Record<SetupPiece, boolean | "unknown"> = {
    "claude-cli": claudeCli === "checking" ? "unknown" : claudeCli === "ready",
    "codex-cli": codexCli === "checking" ? "unknown" : codexCli === "ready",
    // Unused, Antigravity is neither present nor missing: no capability reads it.
    "agy-cli": agyCli === "checking" || agyCli === "not-configured" ? "unknown" : agyCli === "ready",
    "gemini-api-key": isSet(settings.geminiApiKey),
    "openai-api-key": isSet(settings.openaiApiKey),
    "gemini-judge-model": isSet(settings.geminiJudgeModel),
    "openai-judge-model": isSet(settings.openaiJudgeModel),
    ffmpeg: deps.onPath("ffmpeg"),
    ffprobe: deps.onPath("ffprobe"),
    // Like Antigravity: an engine nothing uses is neither present nor missing.
    "local-speech-engine": localEngineInUse ? settings.localSpeechEngine : "unknown",
    "azure-speech-key": settings.pronunciation === "azure" ? settings.azureSpeech : "unknown",
  };
  // A capability is on only when everything it needs is known to be present; a piece is blamed
  // only when it is known to be missing. A CLI still being checked counts against neither.
  const knownPresent = (piece: SetupPiece) => pieces[piece] === true;
  const notKnownMissing = (piece: SetupPiece) => pieces[piece] !== false;

  const needs = requirements(settings);
  const capabilities = Object.fromEntries(
    CAPABILITIES.map((capability) => [capability, satisfied(needs[capability], knownPresent)]),
  ) as Record<SetupCapability, boolean>;
  const missing = PIECES.filter((piece) => pieces[piece] === false).map((piece) => ({
    piece,
    disables: CAPABILITIES.filter((capability) => blockers(needs[capability], notKnownMissing).includes(piece)),
  }));

  return {
    claudeCli,
    codexCli,
    agyCli,
    generationProviders: [...settings.generationProviders],
    verifyProviders: [...settings.verifyProviders],
    arbiterProviders: [...settings.arbiterProviders],
    judges: [...settings.judges],
    transcription: settings.transcription,
    pronunciation: settings.pronunciation,
    localSpeechEngine: settings.localSpeechEngine,
    azureSpeechKey: settings.azureSpeech,
    geminiApiKey: pieces["gemini-api-key"] === true,
    openaiApiKey: pieces["openai-api-key"] === true,
    geminiJudgeModel: pieces["gemini-judge-model"] === true,
    openaiJudgeModel: pieces["openai-judge-model"] === true,
    ffmpeg: pieces.ffmpeg === true,
    ffprobe: pieces.ffprobe === true,
    capabilities,
    missing,
    rubrics: { source: deps.rubricsSource() },
  };
}

export function buildSetupStatusRoutes(deps: SetupStatusDeps) {
  return new Hono()
    .get("/", (c) => c.json(setupStatus(deps)))
    .post("/recheck", async (c) => {
      await deps.recheckClis();
      return c.json(setupStatus(deps));
    });
}
