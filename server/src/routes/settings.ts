import { Hono } from "hono";
import { ZodError } from "zod";
import type { AppSettings, SettingsOptionState, SettingsVM, SetupCliState, SetupStatusVM } from "@toefl-prep/shared";

// GET /api/settings — the saved choices (who writes and checks a Set, who scores, what transcribes
// and what measures pronunciation), with which options this machine can serve.
// PUT /api/settings — saves a full set of choices. The next model call uses them; a job already
// running finishes with the ones it started with. Keys stay in `.env`: nothing here reads or
// writes a secret.

export type SettingsRouteDeps = {
  read: () => AppSettings;
  save: (next: unknown) => AppSettings;
  status: () => SetupStatusVM;
  /** Whether a CLI's executable can be found at all, for one no saved choice has had checked yet. */
  cliInstalled: (provider: "claude" | "codex" | "agy") => boolean;
  /** Re-runs the checks a new choice may need (a CLI's sign-in, the local engine). Not awaited. */
  afterSave: () => void;
};

const CLI_REASON: Record<Exclude<SetupCliState, "ready" | "checking">, string> = {
  "not-installed": "not installed",
  "not-logged-in": "not signed in",
  unavailable: "not responding",
};

function cliOption(state: SetupCliState | "not-configured", installed: boolean): SettingsOptionState {
  if (state === "ready" || state === "checking") return { ready: true };
  // Not checked yet because nothing uses it: all that is known is whether it is installed.
  if (state === "not-configured") return installed ? { ready: true } : { ready: false, reason: "not installed" };
  return { ready: false, reason: CLI_REASON[state] };
}

export function settingsView(deps: SettingsRouteDeps): SettingsVM {
  const status = deps.status();
  const cli = {
    claude: cliOption(status.claudeCli, deps.cliInstalled("claude")),
    codex: cliOption(status.codexCli, deps.cliInstalled("codex")),
    agy: cliOption(status.agyCli, deps.cliInstalled("agy")),
  };
  const gemini: SettingsOptionState = status.geminiApiKey && status.geminiJudgeModel
    ? { ready: true }
    : { ready: false, reason: status.geminiApiKey ? "needs GEMINI_JUDGE_MODEL" : "needs a Gemini key" };
  const openaiHttp = status.openaiApiKey && status.openaiJudgeModel;
  const openai: SettingsOptionState = cli.codex.ready || openaiHttp
    ? { ready: true }
    : { ready: false, reason: "needs Codex or an OpenAI key" };
  const local: SettingsOptionState = status.localSpeechEngine
    ? { ready: true }
    : { ready: false, reason: "not installed" };
  return {
    settings: deps.read(),
    options: {
      cli,
      judges: {
        gemini: { ...gemini, hearsAudio: true },
        openai: { ...openai, hearsAudio: status.openaiApiKey },
        claude: { ...cli.claude, hearsAudio: false },
        agy: { ...cli.agy, hearsAudio: true },
      },
      transcription: { gemini, agy: cli.agy, local },
      pronunciation: {
        off: { ready: true },
        local,
        azure: status.azureSpeechKey
          ? { ready: true }
          : { ready: false, reason: "needs an Azure Speech key" },
      },
    },
  };
}

export function buildSettingsRoutes(deps: SettingsRouteDeps) {
  return new Hono()
    .get("/", (c) => c.json(settingsView(deps)))
    .put("/", async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "The request body is not JSON." }, 400);
      }
      try {
        deps.save(body);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json({ error: "These settings are not valid.", issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
        }
        throw error;
      }
      deps.afterSave();
      return c.json(settingsView(deps));
    });
}
