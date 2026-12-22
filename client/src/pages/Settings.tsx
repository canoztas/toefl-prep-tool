import { useEffect, useId, useState, type ReactNode } from "react";
import type { AppSettings, CliReasoningProvider, JudgeId, SettingsOptionState, SettingsVM } from "@toefl-prep/shared";
import { getSettings, saveSettings } from "../lib/api";
import { requestErrorMessage } from "../lib/requestError";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Chip } from "../ui/Chip";
import { PageHeader, SectionHeader } from "../ui/Heading";
import { Notice } from "../ui/Notice";
import { PageShell } from "../ui/PageShell";
import { Skeleton } from "../ui/Skeleton";
import { cx } from "../ui/cx";
import { CLI_PROVIDER_NAME, JUDGE_LABEL } from "../ui/labels";

// Who does the model work on this machine: which CLIs write and check a new Set, which Judges score
// a Response and who arbitrates, what turns a recording into a transcript, and what measures
// pronunciation. Keys are not entered here; they stay in `.env`, and an option whose key or program
// is missing says what it needs.

const CLI_ORDER: readonly CliReasoningProvider[] = ["claude", "codex", "agy"];
const JUDGE_ORDER: readonly JudgeId[] = ["gemini", "openai", "claude", "agy"];
const PLACE = ["First", "If that fails", "Then"] as const;

const JUDGE_NOTE: Record<JudgeId, string> = {
  gemini: "Gemini over its API. Listens to the recording.",
  openai: "The Codex CLI, or the OpenAI API when a key is set. Without a key it reads the transcript and the measured delivery; with one it listens.",
  claude: "The Claude CLI. Reads the transcript and the measured delivery; it cannot listen.",
  agy: "The Antigravity CLI. Listens to the recording.",
};

const TRANSCRIPTION: ReadonlyArray<{ id: AppSettings["transcription"]; name: string; note: string }> = [
  { id: "gemini", name: "Gemini API", note: "Gemini transcribes and describes the delivery." },
  { id: "agy", name: "Antigravity CLI", note: "The signed-in CLI listens to the recording. No key." },
  { id: "local", name: "On this machine", note: "A speech model run here. No key, and the recording does not leave the machine. Set up once in tools/pronunciation." },
];

const PRONUNCIATION: ReadonlyArray<{ id: AppSettings["pronunciation"]; name: string; note: string }> = [
  { id: "off", name: "Off", note: "Pronunciation is judged only by a Judge that listens." },
  { id: "local", name: "On this machine", note: "A phoneme model scores every sound against the expected words. No key." },
  { id: "azure", name: "Azure Speech", note: "Microsoft's pronunciation assessment. The recording is sent to Azure. Needs AZURE_SPEECH_KEY and AZURE_SPEECH_REGION in .env." },
];

const FIELD = cx(
  "min-h-10 rounded-control border border-rule-strong bg-field pr-7 pl-2.5 text-ui text-ink",
  "transition-colors duration-(--duration-quick) hover:border-graphite disabled:cursor-not-allowed disabled:text-faint",
  "pointer-coarse:min-h-11",
);

function unavailable(state: SettingsOptionState): string {
  return state.ready ? "" : ` (${state.reason ?? "not available"})`;
}

type ProviderOrderProps = {
  label: string;
  value: readonly CliReasoningProvider[];
  options: SettingsVM["options"]["cli"];
  onChange: (next: CliReasoningProvider[]) => void;
};

/** An ordered list of CLIs as up to three selects: the one used, then who stands in when it fails. */
function ProviderOrder({ label, value, options, onChange }: ProviderOrderProps) {
  const id = useId();
  const setPlace = (index: number, pick: CliReasoningProvider | "") => {
    const next = value.filter((provider, i) => i !== index && provider !== pick).slice();
    if (pick !== "") next.splice(Math.min(index, next.length), 0, pick);
    if (next.length > 0) onChange(next);
  };
  return (
    <fieldset className="space-y-2">
      <legend className="text-ui font-medium text-ink">{label}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {PLACE.map((place, index) => {
          // A place appears once the one before it is filled.
          if (index > value.length) return null;
          const current = value[index] ?? "";
          return (
            <label key={place} htmlFor={`${id}-${index}`} className="inline-flex items-center gap-2">
              <span className="text-meta text-graphite">{place}</span>
              <select
                id={`${id}-${index}`}
                className={FIELD}
                value={current}
                onChange={(e) => setPlace(index, e.target.value as CliReasoningProvider | "")}
              >
                {index > 0 && <option value="">Nobody</option>}
                {CLI_ORDER.map((provider) => (
                  <option key={provider} value={provider} disabled={!options[provider].ready && provider !== current}>
                    {CLI_PROVIDER_NAME[provider]}
                    {unavailable(options[provider])}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

type OptionRowProps = {
  type: "checkbox" | "radio";
  name: string;
  checked: boolean;
  state: SettingsOptionState;
  title: string;
  note: string;
  chip?: ReactNode;
  onChange: (checked: boolean) => void;
};

/** One choice with its explanation; an option this machine cannot serve stays visible and says why. */
function OptionRow({ type, name, checked, state, title, note, chip, onChange }: OptionRowProps) {
  const blocked = !state.ready && !checked;
  return (
    <label
      className={cx(
        "flex min-h-12 items-start gap-3 rounded-control border px-3.5 py-3 transition-colors duration-(--duration-quick)",
        "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus",
        checked ? "border-accent bg-accent-wash" : "border-rule-strong bg-field",
        blocked ? "cursor-not-allowed" : "cursor-pointer hover:border-graphite",
      )}
    >
      <input
        type={type}
        name={name}
        className="mt-1"
        checked={checked}
        disabled={blocked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0 space-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className={cx("text-ui font-medium", blocked ? "text-faint" : "text-ink")}>{title}</span>
          {chip}
          {!state.ready && <Chip tone="caution">{state.reason ?? "Not available"}</Chip>}
        </span>
        <span className="block text-meta text-graphite">{note}</span>
      </span>
    </label>
  );
}

function sameSettings(a: AppSettings, b: AppSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export default function Settings() {
  const ids = useId();
  const [view, setView] = useState<SettingsVM | null>(null);
  const [draft, setDraft] = useState<AppSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((loaded) => {
        if (cancelled) return;
        setView(loaded);
        setDraft(loaded.settings);
      })
      .catch((e) => {
        if (!cancelled) setError(requestErrorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const change = (patch: Partial<AppSettings>) => {
    setSaved(false);
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };

  const save = () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    saveSettings(draft)
      .then((next) => {
        setView(next);
        setDraft(next.settings);
        setSaved(true);
      })
      .catch((e) => setError(requestErrorMessage(e)))
      .finally(() => setSaving(false));
  };

  if (!view || !draft) {
    return (
      <PageShell>
        <PageHeader title="Settings" lede="Which models write, check and score on this machine." />
        {error ? <Notice tone="critical" title="Settings could not be loaded">{error}</Notice> : <Skeleton className="h-64" />}
      </PageShell>
    );
  }

  const { options } = view;
  const dirty = !sameSettings(draft, view.settings);
  const toggleJudge = (judge: JudgeId, on: boolean) => {
    const next = JUDGE_ORDER.filter((j) => (j === judge ? on : draft.judges.includes(j)));
    if (next.length > 0) change({ judges: next });
  };
  const listeners = draft.judges.filter((judge) => options.judges[judge].hearsAudio);
  const sameWriterAndChecker = draft.generationProviders[0] === draft.verifyProviders[0];

  return (
    <PageShell>
      <PageHeader
        title="Settings"
        lede="Which models write, check and score on this machine. A change applies to the next Set or the next scoring; work already running finishes as it started."
      />
      <div className="space-y-12">
        <section aria-labelledby={`${ids}-scoring`} className="space-y-4">
          <SectionHeader
            id={`${ids}-scoring`}
            title="Scoring"
            description="Each chosen Judge scores a Speaking or Writing Response on its own. The Arbiter then reads their evidence and writes the Score Report."
          />
          <Card className="space-y-6">
            <fieldset className="space-y-2">
              <legend className="text-ui font-medium text-ink">Judges</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {JUDGE_ORDER.map((judge) => (
                  <OptionRow
                    key={judge}
                    type="checkbox"
                    name={`${ids}-judge`}
                    checked={draft.judges.includes(judge)}
                    state={options.judges[judge]}
                    // Without an OpenAI key this Judge is the Codex CLI, so it is named that way.
                    title={judge === "openai" && !options.judges.openai.hearsAudio ? "Codex (OpenAI)" : JUDGE_LABEL[judge]}
                    note={JUDGE_NOTE[judge]}
                    onChange={(on) => toggleJudge(judge, on)}
                  />
                ))}
              </div>
              {draft.judges.length === 1 && (
                <p className="text-meta text-graphite">With one Judge, every score is marked as a single-Judge score. Two from different model families check each other.</p>
              )}
            </fieldset>
            <ProviderOrder
              label="Arbiter"
              value={draft.arbiterProviders}
              options={options.cli}
              onChange={(arbiterProviders) => change({ arbiterProviders })}
            />
          </Card>
        </section>

        <section aria-labelledby={`${ids}-speaking`} className="space-y-4">
          <SectionHeader
            id={`${ids}-speaking`}
            title="Speaking recordings"
            description="What writes the transcript of a recording, and what measures how it was pronounced."
          />
          <Card className="space-y-6">
            <fieldset className="space-y-2">
              <legend className="text-ui font-medium text-ink">Transcript</legend>
              <div className="grid gap-2 sm:grid-cols-3">
                {TRANSCRIPTION.map((engine) => (
                  <OptionRow
                    key={engine.id}
                    type="radio"
                    name={`${ids}-transcription`}
                    checked={draft.transcription === engine.id}
                    state={options.transcription[engine.id]}
                    title={engine.name}
                    note={engine.note}
                    onChange={() => change({ transcription: engine.id })}
                  />
                ))}
              </div>
            </fieldset>
            <fieldset className="space-y-2">
              <legend className="text-ui font-medium text-ink">Pronunciation measurement</legend>
              <div className="grid gap-2 sm:grid-cols-3">
                {PRONUNCIATION.map((engine) => (
                  <OptionRow
                    key={engine.id}
                    type="radio"
                    name={`${ids}-pronunciation`}
                    checked={draft.pronunciation === engine.id}
                    state={options.pronunciation[engine.id]}
                    title={engine.name}
                    note={engine.note}
                    onChange={() => change({ pronunciation: engine.id })}
                  />
                ))}
              </div>
              <p className="max-w-measure text-meta text-graphite">
                A measurement scores accuracy, fluency and each word on a 0 to 100 scale from the audio itself. The Judges and the
                Arbiter read it as evidence, and the review shows it word by word. It is not an official TOEFL score.
              </p>
            </fieldset>
            {draft.pronunciation === "off" && listeners.length === 0 && (
              <Notice tone="caution" title="Nothing listens to the recording">
                None of the chosen Judges hears audio and no pronunciation engine is on, so Speaking would be scored from the
                transcript alone. Choose a Judge that listens, or turn a measurement on.
              </Notice>
            )}
          </Card>
        </section>

        <section aria-labelledby={`${ids}-sets`} className="space-y-4">
          <SectionHeader
            id={`${ids}-sets`}
            title="New Sets"
            description="Who plans and writes a new Set, and who checks its answer keys afterwards."
          />
          <Card className="space-y-6">
            <ProviderOrder
              label="Writes the Set"
              value={draft.generationProviders}
              options={options.cli}
              onChange={(generationProviders) => change({ generationProviders })}
            />
            <ProviderOrder
              label="Checks the Set"
              value={draft.verifyProviders}
              options={options.cli}
              onChange={(verifyProviders) => change({ verifyProviders })}
            />
            <p className="max-w-measure text-meta text-graphite">
              {sameWriterAndChecker
                ? "The same model writes and checks. Put a different one first under “Checks the Set” to have one model's Set checked by another."
                : "One model's Set is checked by another. A stand-in listed in both could still end up checking its own Set."}
            </p>
          </Card>
        </section>

        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={save} disabled={!dirty || saving}>
            {saving ? "Saving…" : "Save settings"}
          </Button>
          {dirty && (
            <Button variant="quiet" onClick={() => change(view.settings)} disabled={saving}>
              Undo changes
            </Button>
          )}
          <span aria-live="polite" className="text-meta text-graphite">
            {saved && !dirty ? "Saved." : ""}
          </span>
        </div>
        {error && (
          <Notice tone="critical" title="Settings were not saved" live="assertive">
            {error}
          </Notice>
        )}
      </div>
    </PageShell>
  );
}
