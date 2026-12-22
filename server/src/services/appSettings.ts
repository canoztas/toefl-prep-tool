import fs from "node:fs";
import path from "node:path";
import { AppSettingsSchema, type AppSettings } from "@toefl-prep/shared";
import { config } from "../lib/config.js";

// The Settings page's choices: which CLIs write and check a Set, which Judges score, who
// arbitrates, what transcribes a recording and what measures pronunciation. Kept as
// `settings.json` in the data directory, so they follow the data and need no database. The `.env`
// provider lists are what a machine starts with; once the file exists it decides.
//
// Read on every call that needs them, from memory: a save replaces the cached value, so the next
// model call uses the new choice and one already running keeps the choice it started with.

const FILE_NAME = "settings.json";

export function defaultAppSettings(): AppSettings {
  return {
    generationProviders: [...config.generationProviders],
    verifyProviders: [...config.verifyProviders],
    arbiterProviders: ["claude", "codex"],
    judges: ["gemini", "openai"],
    transcription: "gemini",
    pronunciation: "off",
  };
}

let cached: { file: string; settings: AppSettings } | undefined;

function settingsFile(): string {
  return path.join(config.dataDir, FILE_NAME);
}

function readFromDisk(file: string): AppSettings {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return defaultAppSettings();
  }
  try {
    // A file saved by an older version may lack a key added since; the defaults fill it in.
    return AppSettingsSchema.parse({ ...defaultAppSettings(), ...(JSON.parse(raw) as object) });
  } catch {
    console.warn("[settings] settings.json could not be read as settings; using the defaults until it is saved again.");
    return defaultAppSettings();
  }
}

export function getAppSettings(): AppSettings {
  const file = settingsFile();
  if (!cached || cached.file !== file) cached = { file, settings: readFromDisk(file) };
  return cached.settings;
}

/** Validates and stores the choices; throws a ZodError for a shape the schema refuses. */
export function saveAppSettings(next: unknown): AppSettings {
  const settings = AppSettingsSchema.parse(next);
  const file = settingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, file);
  cached = { file, settings };
  return settings;
}

/** Drops the cached value, so the next read comes from disk. For tests that write the file directly. */
export function forgetAppSettings(): void {
  cached = undefined;
}

/** Whether any choice names the Antigravity CLI. A machine that never uses it is never probed. */
export function agyInUse(settings: AppSettings = getAppSettings()): boolean {
  return (
    settings.generationProviders.includes("agy") ||
    settings.verifyProviders.includes("agy") ||
    settings.arbiterProviders.includes("agy") ||
    settings.judges.includes("agy") ||
    settings.transcription === "agy"
  );
}
