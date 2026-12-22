/**
 * Judge-by-Judge calibration against ETS's officially scored samples. Makes real model calls.
 *
 * The two older calibrations (calibrate-writing.ts, calibrate-speaking.ts) measure the pipeline
 * with its Gemini and OpenAI Judges. This one measures whichever Judges it is told to, one at a
 * time, so it also covers the CLI Judges (Codex standing in for OpenAI on a machine with no key,
 * Claude, Antigravity) and shows each Judge's own distance from ETS, which a final score hides.
 *
 * It reads every Calibration Sample in server/test/fixtures/ets-samples/ (`*.json`, one scored
 * sample each: `taskType`, `materials`, `responseText`, `officialScore`, `scoringComment`), so a
 * sample added there joins the next run. ETS's material is not in the public repository
 * (docs/official-rubrics.md); the script stops before any call when the folder holds none.
 *
 * What it runs, in this process, with no server:
 *   - each Judge on each essay sample, through the production `judgeEssay`;
 *   - each Judge on the Speaking samples, one call per Task Type, from the transcript. ETS
 *     published its 2026 Speaking samples as transcripts with no audio, so every Judge gets the
 *     Text Fallback prompt and a Delivery Report that says no audio exists. This measures how a
 *     Judge reads content and the rubric. It says nothing about listening, the transcriber or a
 *     pronunciation engine;
 *   - the Arbiter over those Judge Reports, on the provider list the settings name, unless
 *     `--no-arbiter`. An installed official `samples-scored.md` holds these same responses with
 *     their scores, and the Arbiter's skill reads that file. So while the Arbiter runs, both
 *     official samples files are moved to a temporary directory and put back when it ends: the
 *     Arbiter then sees the shipped illustrations instead (which describe ETS's two Writing samples
 *     in outline but do not quote them). A Judge prompt carries the rubric only, never the samples
 *     file, so the Judges need no such step.
 *
 * Usage, from the repo root (add --env-file=.env when the machine has one):
 *   npx tsx scripts/calibrate-judges.ts                               # the Judges the settings name
 *   npx tsx scripts/calibrate-judges.ts --judges=openai,claude,agy
 *   npx tsx scripts/calibrate-judges.ts --tasks=email,discussion --no-arbiter
 *
 * Cost: per essay sample, one call per Judge and one Arbiter call; per Speaking Task Type, one
 * call per Judge and one Arbiter call.
 *
 * Exits 2 when there is no sample or an argument is wrong, 1 when a Judge failed or a final score
 * (a Judge's, with --no-arbiter) is more than 1.0 from ETS's.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { JUDGE_IDS, type DeliveryReport, type JudgeId, type JudgeReport } from "@toefl-prep/shared";
import { getAppSettings } from "../server/src/services/appSettings.js";
import { aggregate, aggregateSpeaking } from "../server/src/services/arbiter.js";
import { geminiCall, judgeEssay, openAiJudgeIsCodexOnly, runCliJudge } from "../server/src/services/judges/index.js";
import {
  composeSpeakingJudgePrompt,
  judgeSpeakingTextFallback,
  requestSpeakingReport,
  type SpeakingJudgeItem,
} from "../server/src/services/judges/speaking.js";
import { officialReferencePath, rubricsSource } from "../server/src/services/skillReferences.js";
import { ETS_SAMPLE_FIXTURES_DIR, missingEtsMaterialMessage } from "./lib/etsLocal.js";

const TARGET_DELTA = 0.5;
const HARD_BOUND_DELTA = 1.0;
const TASK_TYPES = ["email", "discussion", "listen_repeat", "interview"] as const;
type TaskType = (typeof TASK_TYPES)[number];

const SampleSchema = z.object({
  taskType: z.enum(TASK_TYPES),
  materials: z.record(z.string(), z.unknown()),
  responseText: z.string().min(1),
  officialScore: z.number().min(0).max(5),
  scoringComment: z.string().optional(),
});
type Sample = z.infer<typeof SampleSchema> & { name: string };

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function listArg<T extends string>(name: string, allowed: readonly T[]): T[] | undefined {
  const arg = process.argv.slice(2).find((value) => value.startsWith(`--${name}=`));
  if (!arg) return undefined;
  const values = arg.slice(name.length + 3).split(",").map((value) => value.trim()).filter(Boolean);
  const unknown = values.filter((value) => !(allowed as readonly string[]).includes(value));
  if (unknown.length > 0 || values.length === 0) fail(`--${name} takes a comma-separated list of: ${allowed.join(", ")}`);
  return values as T[];
}

const knownFlags = /^--(judges=|tasks=|no-arbiter$)/;
const strayArg = process.argv.slice(2).find((value) => !knownFlags.test(value));
if (strayArg) fail(`unknown argument ${JSON.stringify(strayArg)}; expected --judges=, --tasks= or --no-arbiter`);

const judges: JudgeId[] = listArg("judges", JUDGE_IDS) ?? [...getAppSettings().judges];
const tasks: TaskType[] = listArg("tasks", TASK_TYPES) ?? [...TASK_TYPES];
const runArbiter = !process.argv.includes("--no-arbiter");

function loadSamples(): Sample[] {
  if (!fs.existsSync(ETS_SAMPLE_FIXTURES_DIR)) fail(missingEtsMaterialMessage([`${ETS_SAMPLE_FIXTURES_DIR}/`]));
  const samples = fs.readdirSync(ETS_SAMPLE_FIXTURES_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => {
      const parsed = SampleSchema.safeParse(JSON.parse(fs.readFileSync(path.join(ETS_SAMPLE_FIXTURES_DIR, name), "utf8")));
      if (!parsed.success) fail(`${ETS_SAMPLE_FIXTURES_DIR}/${name} is not a Calibration Sample: ${parsed.error.issues[0]?.message}`);
      return { ...parsed.data, name: name.replace(/\.json$/, "") };
    })
    .filter((sample) => tasks.includes(sample.taskType));
  if (samples.length === 0) fail(missingEtsMaterialMessage([`${ETS_SAMPLE_FIXTURES_DIR}/*.json`]));
  return samples;
}

// One row per sample: ETS's score, each Judge's (null when that Judge failed), the Arbiter's final.
type Row = { sample: string; taskType: TaskType; official: number; judgeScores: Partial<Record<JudgeId, number | null>>; final?: number | null };
const rows: Row[] = [];

async function settle<T>(label: string, work: () => Promise<T>): Promise<T | null> {
  const started = Date.now();
  try {
    const value = await work();
    console.log(`  ${label}: done in ${Math.round((Date.now() - started) / 1000)}s`);
    return value;
  } catch (error) {
    console.log(`  ${label}: FAILED after ${Math.round((Date.now() - started) / 1000)}s (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}

// --- official samples files, kept away from the Arbiter ---------------------------------------

const SAMPLES_FILES = [
  ".claude/skills/toefl-writing/references/samples-scored.md",
  ".claude/skills/toefl-speaking/references/samples-scored.md",
].map(officialReferencePath);
let heldOut: { from: string; to: string }[] = [];

function holdOutSamples(): void {
  const present = SAMPLES_FILES.filter((file) => fs.existsSync(file));
  if (present.length === 0) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toefl-calibrate-held-out-"));
  heldOut = present.map((from, index) => ({ from, to: path.join(dir, `${index}-samples-scored.md`) }));
  for (const { from, to } of heldOut) {
    fs.copyFileSync(from, to);
    fs.rmSync(from);
  }
  console.log(`\nMoved ${present.length} official samples file(s) aside for the Arbiter calls: ${dir}`);
}

function restoreSamples(): void {
  for (const { from, to } of heldOut) {
    if (!fs.existsSync(from)) fs.copyFileSync(to, from);
  }
  if (heldOut.length > 0) {
    fs.rmSync(path.dirname(heldOut[0].to), { recursive: true, force: true });
    console.log(`Put the official samples file(s) back.`);
  }
  heldOut = [];
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    restoreSamples();
    process.exit(130);
  });
}

// --- essays -----------------------------------------------------------------------------------

type EssayRun = { sample: Sample; taskType: "email" | "discussion"; itemId: string; reports: JudgeReport[]; row: Row };

async function judgeEssaySample(sample: Sample): Promise<EssayRun> {
  const taskType = sample.taskType as "email" | "discussion";
  const itemId = typeof sample.materials.id === "string" ? sample.materials.id : `${taskType}-1`;
  const materials = { ...sample.materials, id: itemId };
  console.log(`\n=== ${sample.name} (${taskType}), ETS score ${sample.officialScore} ===`);
  const row: Row = { sample: sample.name, taskType, official: sample.officialScore, judgeScores: {} };
  const reports: JudgeReport[] = [];
  await Promise.all(judges.map(async (judge) => {
    const result = await settle(`judge ${judge}`, () => judgeEssay(judge, { taskType, materials, responseText: sample.responseText }));
    const item = result?.report.items[0];
    row.judgeScores[judge] = item?.score ?? null;
    // The Arbiter matches Judge evidence by Item id, so a Judge that renamed the Item is put right.
    if (result && item) reports.push({ ...result.report, items: [{ ...item, itemId }] });
  }));
  rows.push(row);
  return { sample, taskType, itemId, reports, row };
}

async function arbitrateEssay(run: EssayRun): Promise<void> {
  if (run.reports.length === 0) return void (run.row.final = null);
  const result = await settle(`arbiter ${run.sample.name}`, () => aggregate({
    taskType: run.taskType,
    itemId: run.itemId,
    materials: { ...run.sample.materials, id: run.itemId },
    responseText: run.sample.responseText,
    judgeReports: run.reports,
  }));
  run.row.final = result?.report.items[0]?.finalScore ?? null;
  if (result) console.log(`    arbitrated by ${result.provider}: ${result.report.items[0]?.reconciliationNote ?? ""}`);
}

// --- speaking, from the transcript ------------------------------------------------------------

const NO_AUDIO_DELIVERY: DeliveryReport = {
  paceWpm: null,
  pauses: "not available: ETS published this sample as a transcript, with no audio.",
  intelligibility: "not available: transcript-only calibration, no audio.",
  suspectedMispronunciations: [],
  intonation: "not available: transcript-only calibration, no audio.",
};

type SpeakingTask = "listen_repeat" | "interview";
type SpeakingRun = { taskType: SpeakingTask; items: SpeakingJudgeItem[]; reports: JudgeReport[]; rowByItem: Map<string, Row> };

async function speakingTextJudge(judge: JudgeId, taskType: SpeakingTask, items: SpeakingJudgeItem[]): Promise<JudgeReport> {
  const prompt = composeSpeakingJudgePrompt(taskType, items, "text-fallback");
  if (judge === "gemini") {
    const report = await requestSpeakingReport("gemini", prompt, (value) => geminiCall(value, fetch));
    return { ...report, judge, taskType };
  }
  if (judge === "openai" && !openAiJudgeIsCodexOnly()) return (await judgeSpeakingTextFallback({ taskType, items })).report;
  return { ...(await runCliJudge(judge, { prompt })), judge, taskType };
}

async function judgeSpeakingSamples(taskType: SpeakingTask, samples: Sample[]): Promise<SpeakingRun> {
  console.log(`\n=== ${taskType}: ${samples.length} sample(s), from the transcript ===`);
  const rowByItem = new Map<string, Row>();
  const items: SpeakingJudgeItem[] = samples.map((sample, index) => {
    const itemId = `${taskType === "interview" ? "int" : "lr"}-${index + 1}`;
    const row: Row = { sample: sample.name, taskType, official: sample.officialScore, judgeScores: {} };
    rows.push(row);
    rowByItem.set(itemId, row);
    const prompt = taskType === "interview"
      ? { question: String(sample.materials.interviewerQuestion ?? "") }
      : { target: String(sample.materials.promptSentence ?? "") };
    return {
      itemId,
      // Never read: every Judge here gets the Text Fallback prompt and no recording.
      audioPath: "(no audio: transcript-only calibration)",
      transcript: sample.responseText,
      deliveryReport: NO_AUDIO_DELIVERY,
      ...prompt,
    };
  });
  const reports: JudgeReport[] = [];
  await Promise.all(judges.map(async (judge) => {
    const report = await settle(`judge ${judge}`, () => speakingTextJudge(judge, taskType, items));
    for (const [itemId, row] of rowByItem) row.judgeScores[judge] = report?.items.find((item) => item.itemId === itemId)?.score ?? null;
    if (report) reports.push(report);
  }));
  return { taskType, items, reports, rowByItem };
}

async function arbitrateSpeaking(run: SpeakingRun): Promise<void> {
  if (run.reports.length === 0) {
    for (const row of run.rowByItem.values()) row.final = null;
    return;
  }
  const result = await settle(`arbiter ${run.taskType}`, () => aggregateSpeaking({
    taskType: run.taskType,
    items: run.items.map(({ itemId, target, question, transcript, deliveryReport }) => ({
      itemId, transcript, deliveryReport, ...(target ? { target } : {}), ...(question ? { question } : {}),
    })),
    judgeReports: run.reports,
    modes: Object.fromEntries(run.reports.map((report) => [report.judge, "text-fallback" as const])),
  }));
  for (const [itemId, row] of run.rowByItem) row.final = result?.report.items.find((item) => item.itemId === itemId)?.finalScore ?? null;
  if (result) console.log(`    arbitrated by ${result.provider}`);
}

// --- run --------------------------------------------------------------------------------------

const samples = loadSamples();
console.log(`Calibration Samples: ${samples.length} (${ETS_SAMPLE_FIXTURES_DIR})`);
console.log(`Judges: ${judges.join(", ")}${judges.includes("openai") && openAiJudgeIsCodexOnly() ? " (openai is the Codex CLI alone: no OpenAI key or Judge model)" : ""}`);
console.log(`Arbiter: ${runArbiter ? getAppSettings().arbiterProviders.join(", then ") : "not run"}`);
console.log(`Rubrics the Judges score with: ${rubricsSource()}`);

const essayRuns: EssayRun[] = [];
for (const sample of samples.filter((s) => s.taskType === "email" || s.taskType === "discussion")) {
  essayRuns.push(await judgeEssaySample(sample));
}
const speakingRuns: SpeakingRun[] = [];
for (const taskType of ["listen_repeat", "interview"] as const) {
  const ofType = samples.filter((s) => s.taskType === taskType);
  if (ofType.length > 0) speakingRuns.push(await judgeSpeakingSamples(taskType, ofType));
}

if (runArbiter) {
  holdOutSamples();
  try {
    for (const run of essayRuns) await arbitrateEssay(run);
    for (const run of speakingRuns) await arbitrateSpeaking(run);
  } finally {
    restoreSamples();
  }
}

const show = (score: number | null | undefined): string => (score === undefined ? "" : score === null ? "failed" : String(score));
const columns = ["sample", "ETS", ...judges, ...(runArbiter ? ["final"] : [])];
const table = rows.map((row) => [row.sample, String(row.official), ...judges.map((judge) => show(row.judgeScores[judge])), ...(runArbiter ? [show(row.final)] : [])]);
const widths = columns.map((column, index) => Math.max(column.length, ...table.map((line) => line[index].length)));
const line = (cells: string[]): string => cells.map((cell, index) => cell.padEnd(widths[index])).join("  ");
console.log(`\n=== scores ===\n${line(columns)}\n${widths.map((width) => "-".repeat(width)).join("  ")}`);
for (const cells of table) console.log(line(cells));

function summarize(label: string, pick: (row: Row) => number | null | undefined): void {
  const pairs = rows.flatMap((row) => {
    const score = pick(row);
    return typeof score === "number" ? [score - row.official] : [];
  });
  const failed = rows.filter((row) => pick(row) === null).length;
  if (pairs.length === 0) return console.log(`${label.padEnd(8)} no score${failed ? ` (${failed} failed)` : ""}`);
  const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
  const worst = Math.max(...pairs.map(Math.abs));
  console.log(
    `${label.padEnd(8)} mean |score - ETS| ${mean(pairs.map(Math.abs)).toFixed(2)}, mean (score - ETS) ${mean(pairs) >= 0 ? "+" : ""}${mean(pairs).toFixed(2)}, ` +
      `worst ${worst}, within ${TARGET_DELTA}: ${pairs.filter((d) => Math.abs(d) <= TARGET_DELTA).length}/${pairs.length}` +
      `${failed ? `, ${failed} failed` : ""}`,
  );
}
console.log(`\n=== distance from ETS (${rows.length} samples) ===`);
for (const judge of judges) summarize(judge, (row) => row.judgeScores[judge]);
if (runArbiter) summarize("final", (row) => row.final);
console.log(
  `\nEvery ETS sample here is scored 4 or 5, so this shows whether a Judge is too harsh on good responses, and not ` +
    `whether it is too generous to weak ones. Speaking was judged from transcripts: nothing here measures listening.`,
);

const decisive = (row: Row): (number | null | undefined)[] => (runArbiter ? [row.final] : judges.map((judge) => row.judgeScores[judge]));
const judgeFailed = rows.some((row) => judges.some((judge) => row.judgeScores[judge] === null));
const outOfBound = rows.some((row) => decisive(row).some((score) => score === null || (typeof score === "number" && Math.abs(score - row.official) > HARD_BOUND_DELTA)));
if (judgeFailed || outOfBound) {
  console.error(`\nFAIL: ${[judgeFailed && "a Judge failed", outOfBound && `a score is missing or more than ${HARD_BOUND_DELTA} from ETS's`].filter(Boolean).join("; ")}.`);
  process.exit(1);
}
console.log(`\nAll scores within ${HARD_BOUND_DELTA} of ETS's.`);
process.exit(0);
