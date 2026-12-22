import { z } from "zod";
import { JUDGE_IDS } from "./schemas/scoring.js";

// The choices the User makes on the Settings page: which models write, check and score. The server
// keeps them in `settings.json` in its data directory; the values in `.env` are only what a machine
// starts with before anything is saved.

export const CLI_PROVIDER_IDS = ["claude", "codex", "agy"] as const;
export const TRANSCRIPTION_ENGINES = ["gemini", "agy", "local"] as const;
export const PRONUNCIATION_ENGINES = ["off", "local", "azure"] as const;

export type TranscriptionEngine = (typeof TRANSCRIPTION_ENGINES)[number];
export type PronunciationEngine = (typeof PRONUNCIATION_ENGINES)[number];

function orderedUnique<T extends string>(values: readonly [T, ...T[]]) {
  return z
    .array(z.enum(values))
    .min(1)
    .refine((list) => new Set(list).size === list.length, { message: "a name may appear once" });
}

/**
 * - `generationProviders`, `verifyProviders`, `arbiterProviders`: CLIs in the order they are tried.
 *   The first is used; a later one stands in only after a failure another provider could survive.
 * - `judges`: every Judge listed scores each Response, independently. Two from different model
 *   families is the design the scores were calibrated with; one is allowed and marks the score as
 *   single-Judge.
 * - `transcription`: what turns a recording into its transcript and Delivery Report.
 * - `pronunciation`: what measures pronunciation from the recording, or "off".
 */
export const AppSettingsSchema = z.object({
  generationProviders: orderedUnique(CLI_PROVIDER_IDS),
  verifyProviders: orderedUnique(CLI_PROVIDER_IDS),
  arbiterProviders: orderedUnique(CLI_PROVIDER_IDS),
  judges: orderedUnique(JUDGE_IDS),
  transcription: z.enum(TRANSCRIPTION_ENGINES),
  pronunciation: z.enum(PRONUNCIATION_ENGINES),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

/** Whether an option on the Settings page can be used on this machine, and why not when it cannot. */
export type SettingsOptionState = { ready: boolean; reason?: string };

/** What `GET /api/settings` returns: the saved choices and which options this machine can serve. */
export interface SettingsVM {
  settings: AppSettings;
  options: {
    cli: Record<(typeof CLI_PROVIDER_IDS)[number], SettingsOptionState>;
    judges: Record<(typeof JUDGE_IDS)[number], SettingsOptionState & { hearsAudio: boolean }>;
    transcription: Record<TranscriptionEngine, SettingsOptionState>;
    pronunciation: Record<PronunciationEngine, SettingsOptionState>;
  };
}
