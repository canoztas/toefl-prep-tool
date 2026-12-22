import fs from "node:fs";
import path from "node:path";
import type { DeliveryReport, PronunciationReport } from "@toefl-prep/shared";
import { config } from "../../lib/config.js";
import type { DiffOp } from "../wordDiff.js";
import { RUBRIC_DIMENSIONS, judgeVisibleText, resolveSkillReference } from "../skillReferences.js";

const RUBRIC_FILE = { email: "rubric-email.md", discussion: "rubric-academic-discussion.md" } as const;
export const DIMENSIONS = { email: RUBRIC_DIMENSIONS.email, discussion: RUBRIC_DIMENSIONS.discussion } as const;

const SPEAKING_RUBRIC_FILE = { listen_repeat: "rubric-listen-and-repeat.md", interview: "rubric-interview.md" } as const;
export const SPEAKING_DIMENSIONS = {
  listen_repeat: RUBRIC_DIMENSIONS.listen_repeat,
  interview: RUBRIC_DIMENSIONS.interview,
} as const;

// Read on every prompt rather than cached, through the same official-copy rule the Arbiter's two
// routes apply (skillReferences.ts): a copy installed while the server runs is what the next Judge
// sees, and what GET /api/setup-status reports is what the Judges are scoring with. The text goes
// through judgeVisibleText, which drops the sections written for the skill's own Arbiter.
function loadRubric(skillDir: string, filename: string): string {
  const resolved = resolveSkillReference(`.claude/skills/${skillDir}/references/${filename}`, config.projectRoot);
  return judgeVisibleText(fs.readFileSync(path.join(config.projectRoot, resolved.relativePath), "utf8"));
}

function rubric(taskType: keyof typeof RUBRIC_FILE): string {
  return loadRubric("toefl-writing", RUBRIC_FILE[taskType]);
}

function speakingRubric(taskType: keyof typeof SPEAKING_RUBRIC_FILE): string {
  return loadRubric("toefl-speaking", SPEAKING_RUBRIC_FILE[taskType]);
}

export function composeJudgePrompt(taskType: "email" | "discussion", materials: object, responseText: string): string {
  const dims = DIMENSIONS[taskType];
  return [
    `You are an independent TOEFL iBT 2026 Writing rater. Score the response below on the 0–5 scale of the rubric that follows, strictly and on your own judgment.`,
    `## Rubric\n${rubric(taskType)}`,
    `## Task materials\n\`\`\`json\n${JSON.stringify(materials, null, 2)}\n\`\`\``,
    `## Test taker's response\n${responseText}`,
    `## Output`,
    `Return ONLY a JSON object, no prose, matching exactly:`,
    `{"judge":"gemini|openai","taskType":"${taskType}","items":[{"itemId":"<the item id from materials>","score":<0-5 in 0.5 steps>,"dimensions":[{"name":<one of ${JSON.stringify(dims)}>,"score":<0-5 in 0.5 steps>,"evidence":"<short quote-grounded justification>"}],"deductions":[{"quote":"<verbatim from the response>","issue":"...","fix":"...","category":"grammar|vocab|elaboration|register|coherence|pronunciation-proxy|content|completeness"}]}]}`,
    `Provide all four dimensions in the order given. Every deduction quote must appear verbatim in the response.`,
  ].join("\n\n");
}

// A pronunciation engine's measurement, as the Judge reads it: the overall figures, then only the
// words that were not said cleanly, each with its weakest sounds. A measurement is evidence of how
// the words sounded, which a transcript cannot show; the Judge still scores on the rubric.
const WORST_WORDS_SHOWN = 25;
export function pronunciationEvidence(report: PronunciationReport): string {
  const figure = (label: string, value: number | null) => (value === null ? [] : [`${label} ${Math.round(value)}`]);
  const overall = [
    ...figure("accuracy", report.accuracy),
    ...figure("fluency", report.fluency),
    ...figure("prosody", report.prosody),
    ...figure("completeness", report.completeness),
  ].join(", ");
  const flagged = report.words
    .filter((w) => w.errorType !== "none")
    .slice(0, WORST_WORDS_SHOWN)
    .map((w) => {
      const weak = (w.phonemes ?? []).filter((p) => p.accuracy < 60).map((p) => `/${p.phoneme}/`).join(" ");
      const score = w.accuracy === null ? "" : ` ${Math.round(w.accuracy)}`;
      return `"${w.word}" (${w.errorType}${score}${weak ? `; weak sounds ${weak}` : ""})`;
    });
  return [
    `Measured pronunciation (a phoneme-level acoustic measurement of the recording against the expected words, on 0-100 scales; it is a measurement, not a guess from the transcript): ${overall}.`,
    flagged.length > 0
      ? `Words it flagged: ${flagged.join(", ")}.`
      : `It flagged no word as mispronounced, omitted or inserted.`,
    `Weigh it as strong evidence for the intelligibility and delivery aspects of the rubric; it says nothing about content, grammar or vocabulary.`,
  ].join(" ");
}

// audioPath: the webm for the Gemini call, the mp3 for the OpenAI call (the Gemini call declares its
// mime from the file extension; the OpenAI call always declares mp3). `target` is set for
// listen_repeat Items, `question` for interview Items; `diff` (wordDiff's target-vs-transcript
// alignment) only for listen_repeat.
export type SpeakingJudgeItem = {
  itemId: string;
  audioPath: string;
  transcript: string;
  deliveryReport: DeliveryReport;
  target?: string;
  question?: string;
  diff?: DiffOp[];
};

// mode "audio" (the default) tells the Judge the attached recordings are the primary evidence, over
// the ASR transcript (ADR 0002). mode "text-fallback" is for Text Fallback, where no audio is sent:
// it replaces that sentence with a no-audio note, so the Judge cannot claim to have listened.
export function composeSpeakingJudgePrompt(
  taskType: "listen_repeat" | "interview",
  items: SpeakingJudgeItem[],
  mode: "audio" | "audio-files" | "text-fallback" = "audio",
  // For "audio-files": the file each Item's recording was copied to, in the call's own directory.
  files: ReadonlyArray<{ itemId: string; name: string }> = [],
): string {
  const dims = SPEAKING_DIMENSIONS[taskType];
  const itemBlocks = items.map((item) => {
    const lines = [`### Item ${item.itemId}`];
    lines.push(
      taskType === "listen_repeat"
        ? `Target sentence (what the speaker was asked to repeat exactly): "${item.target ?? ""}"`
        : `Interview question the speaker was answering: "${item.question ?? ""}"`
    );
    lines.push(`ASR transcript (an automatic speech-to-text approximation — NOT ground truth): "${item.transcript}"`);
    const { pronunciation, ...delivery } = item.deliveryReport;
    lines.push(`Delivery report, describing HOW it was said (not what it means): ${JSON.stringify(delivery)}`);
    if (pronunciation) lines.push(pronunciationEvidence(pronunciation));
    const file = files.find((f) => f.itemId === item.itemId);
    if (file) lines.push(`Recording file: ${file.name}`);
    if (taskType === "listen_repeat" && item.diff) {
      lines.push(`Word-level diff, target vs transcript (match/substitution/omission/insertion): ${JSON.stringify(item.diff)}`);
    }
    return lines.join("\n");
  });
  const evidenceFraming =
    mode === "audio"
      ? `The audio parts accompanying this prompt (each labeled "Item <id> audio:") are the PRIMARY evidence for your scoring. The transcript given per item below is only an ASR approximation and can contain transcription errors — listen to the audio yourself and trust what you actually hear over the transcript text when the two disagree.`
      : mode === "audio-files"
        ? `Each item's recording is an audio file in your working directory, named on the item's "Recording file" line. Read every file and listen to it before you score: the recordings are the PRIMARY evidence. The transcript given per item is only an ASR approximation and can contain transcription errors, so trust what you actually hear over the transcript text when the two disagree. Use no other tool and read no other file.`
        : `No audio is available for this evaluation — score from the transcript and Delivery Report only. Where they give no evidence about a dimension, that absence is not a weakness: do not mark the dimension down for it, and do not let it pull the item's score down.`;
  // Said here and not only in a rubric file: an installed official copy replaces the shipped rubric,
  // and ETS's guide leaves these three things unsaid, though ETS's own scored samples show them.
  // Measured with scripts/calibrate-judges.ts: without this, every Judge read ETS's 5-level
  // interview transcripts as an essay and scored them 3 to 4.5, for points listed instead of
  // developed, for one agreement slip, and for their fillers.
  const spontaneousSpeechNote =
    taskType === "interview"
      ? [[
          `Apply the rubric to what this task is: an unprepared spoken answer of at most 45 seconds.`,
          `- "Well elaborated" means the speaker answers the question that was asked and backs it with a few relevant reasons, details or examples in connected speech. It does not mean essay-style development: do not lower a score because points are given briefly, because a point has no example of its own, or because some further angle of the question was left out.`,
          `- The transcript keeps fillers ("um", "uh", "like"), restarts and pauses. They are a normal part of natural speech at the top of the scale too. Do not lower any score for them or list them as deductions unless they are frequent or long enough to break up the message.`,
          `- An occasional slip of the kind fluent speakers make in real time (an agreement error, a missing or extra article) that leaves the meaning fully clear is compatible with a 5. Language costs a band when its range is limited or its errors blur the meaning.`,
          `Lower scores still apply in full to a response that is thin, off the question, halting or hard to follow.`,
        ].join("\n")]
      : [];
  return [
    `You are an independent TOEFL iBT 2026 Speaking rater. Score the responses below on the 0–5 scale of the rubric that follows, strictly and on your own judgment.`,
    evidenceFraming,
    ...spontaneousSpeechNote,
    `## Rubric\n${speakingRubric(taskType)}`,
    `## Items\n${itemBlocks.join("\n\n")}`,
    `## Output`,
    `Return ONLY a JSON object, no prose, matching exactly:`,
    `{"judge":"gemini|openai","taskType":"${taskType}","items":[{"itemId":"<the item id above>","score":<0-5 in 0.5 steps>,"dimensions":[{"name":<one of ${JSON.stringify(dims)}>,"score":<0-5 in 0.5 steps>,"evidence":"<short quote-grounded justification>"}],"deductions":[{"quote":"<verbatim from the transcript>","issue":"...","fix":"...","category":"grammar|vocab|elaboration|register|coherence|pronunciation-proxy|content|completeness"}]}]}`,
    `Provide exactly one item entry per item listed above, in the same order, with itemId matching exactly. Provide all ${dims.length} dimensions in the order given for each item. Every deduction quote must appear verbatim in that item's transcript.`,
  ].join("\n\n");
}
