// ---------------------------------------------------------------------------
// Option-quality checks shared by readingGenerator.ts and listeningGenerator.ts: the
// position-reference rule for Explanations (PART 1) and the option-length cue (PART 2). Each is an
// algorithm with a vocabulary, so it has one definition here rather than a copy per generator.
//
// The file holds model-visible TARGETS (PART 1's prompt fragments) and gate-only TOLERANCES (PART 2's
// numbers). A spawned CLI cannot read this file (claudeRunner.ts denies `Read` on `server/**`), but
// the two are kept apart anyway: a model-visible target and a gate-only tolerance must never leak
// into each other in either direction, so no number crosses between the two halves of this file.
// ---------------------------------------------------------------------------

// ===========================================================================
// PART 1 — the position-reference rule: detector and prompt text, ONE artifact
// ===========================================================================
//
// Both generators shuffle every MCQ's options as the last change to a Set
// (`rebalanceReadingOptionOrder` / `rebalanceListeningOptionOrder`), so an `explanation` that names
// an option by its position or label describes a slot the shuffle may reassign. A flagged
// Explanation is sent for a rewrite; one still flagged when the repair budget runs out keeps its
// Item's option order (`finishVerifiedSet`), so it stays true.
//
// The detector and the prompt are designed together. An instruction that only says "never name an
// option by its slot" pushes the model to paraphrase the ban — "option A" becomes "the first one"
// or "the choice listed last" — and each paraphrase lands outside a narrow regex. So:
//   * The prompt states the REQUIRED FORM positively (POSITION_REFERENCE_REQUIRED_FORM): point at an
//     option only by what it says. Explanations usually already describe each option's content
//     behind the label, so complying is a deletion, not a rewrite.
//   * The prompt names the forbidden class by example (POSITION_REFERENCE_FORBIDDEN_EXAMPLES),
//     covering every family the detector knows, so there is no unnamed neighbour to drift into.
//   * The detector implements that class (POSITION_REFERENCE_PATTERNS).
//   * `optionQuality.test.ts` pins the join: every forbidden example is caught by the detector and
//     every required-form example is not.

/** Words that place an option in the list rather than describe it. */
const ORDINAL =
  "(?:first|second|third|fourth|fifth|last|final|top|topmost|bottom|bottommost|former|latter|preceding|1st|2nd|3rd|4th|5th)";
/** "the first two options", "the last three choices". */
const COUNT = "(?:\\s+(?:two|three|four|2|3|4))?";
/** What may not stand right after a bare option letter if it is to count as one. */
const NOT_IN_TOKEN = "(?![A-Za-z0-9_\\-'’])";
/** What may not stand right before one: "q-A" and the "B" of "2B" are not labels. */
const NOT_AFTER_TOKEN = "(?<![A-Za-z0-9_\\-'’])";
/**
 * Nouns a capital letter names something else after: "Plan B is cheaper", "vitamin C is added",
 * "Hall A was closed". A Stimulus that labels its own things this way is common in campus and lab
 * content, and an Explanation quotes it. Listed in lower case; LETTERED_NOUN accepts each with a
 * capital too ("Plan B" opens a sentence as often as not) and in the plural ("groups A and B").
 */
const LETTERED_NOUNS =
  "vitamin|plan|hall|room|group|section|part|type|grade|building|gate|platform|exhibit|figure|table|appendix|level|class|team|sample|zone|lot|wing|block|unit|phase|stage|terminal|route|line|track|tier|panel|studio|lab|speaker|student|person|company|point|site|field|version|model|method|process|condition|trial|species|hepatitis|floor|door|bus|shelf|aisle|row|column|step|form|schedule|item";
const LETTERED_NOUN = `(?:${LETTERED_NOUNS
  .split("|")
  .map((noun) => `[${noun[0]!.toUpperCase()}${noun[0]!}]${noun.slice(1)}`)
  .join("|")})s?`;
const NOT_AFTER_LETTERED_NOUN = `(?<!\\b${LETTERED_NOUN}\\s)`;
/** What joins two bare letters: "A, C" · "B and D" · "A or B" · "A, and C". */
const LETTER_JOIN = "\\s*(?:,|,?\\s*(?:and|or|&))\\s*";
/** A letter after an article is a grade or a thing, never a label: "an A is not required", "a B or
 * higher". */
const NOT_AFTER_ARTICLE = "(?<!\\b[Aa]n?\\s)";
/** The later letters of a list are the noun's or the article's too: in "Groups A and B were
 * compared", "Rooms A, B and C" and "an A or B is not required", "B were", "B and C" and "B is" say
 * nothing about an option. */
const NOT_AFTER_LETTERED_LIST = `(?<!\\b(?:${LETTERED_NOUN}|[Aa]n?)\\s(?:[A-D]${LETTER_JOIN})+)`;
/**
 * A capital "A" after an answer word is a label unless it opens English the Explanation quotes:
 * "the answer is A new station stop was added" is the article, "the answer is A because" is the
 * label. So a lower-case word may follow it only when it is one no article stands before.
 */
const NOT_AN_ARTICLE =
  "(?!\\s+(?!(?:is|are|was|and|or|because|since|as|not|but|instead|which|if|when|though|for|here|than)\\b)[a-z])";
/**
 * A label letter up to `last`. Only "A" is ever an article, so only "A" carries the guard: "Option B
 * fits the notice" and "pick C instead" are labels whatever word follows.
 */
const labelLetter = (last: "D" | "E"): string =>
  `(?:A${NOT_IN_TOKEN}${NOT_AN_ARTICLE}|[B-${last}]${NOT_IN_TOKEN})`;

/**
 * Several arms name an option by ordinal or bare letter alone, with no option noun: `ordinal-loose`
 * ("the first one"), `letter-verdict` ("A is wrong"), `letter-colon` ("A: not mentioned") and
 * `letter-pair` ("B and D"). Those phrases are about an option only when their sentence is about the
 * answer; otherwise they are ordinary description, and a Listening Explanation cites the
 * transcript, which enumerates things ("the first one leaves at nine", "groups A and B"). So those
 * arms match only in a sentence that also holds an answer-context word. "key" counts only as the
 * noun closing its phrase ("A is the key"): before another word it is the adjective of "the key
 * detail" and "the key phrase", which an Explanation uses about the Stimulus all the time.
 *
 * The trade is deliberate. A false positive cannot always be removed by a rewrite, so its Item may
 * re-flag every round, pay for a rewrite each time and publish with a note it did not earn; a
 * missed ordinal costs one Explanation that may name the wrong slot. The prompt and both generation
 * guides forbid the whole class regardless of what this regex catches.
 */
const ANSWER_CONTEXT_RE =
  /\b(?:correct|incorrect|wrong|answers?|key(?!\s+[A-Za-z])|keyed|distractors?|contradict\w*|unsupported|irrelevant|not\s+(?:mentioned|stated|supported|said)|never\s+(?:mentioned|stated|said)|(?:is|are)\s+(?:right|true|false))\b/iu;
/** Sentences, not comma clauses: "the first one, about parking, is wrong" is one statement. */
const CLAUSE_BOUNDARY_RE = /[.!?;\n]/u;

export type PositionReferencePattern = {
  readonly name: string;
  readonly re: RegExp;
  /** When true the match only counts if its own sentence is about the answer — see ANSWER_CONTEXT_RE. */
  readonly needsAnswerContext?: boolean;
};

/** Each pattern is named so a test failure says WHICH family fired, and so the battery in
 * optionQuality.test.ts can report coverage family by family rather than as one boolean. */
export const POSITION_REFERENCE_PATTERNS: readonly PositionReferencePattern[] = [
  // option A · Option (B) · choice C · options A and C · the answer is B · Answer: C.
  // Upper-case letters only: "the answer a new station stop…" would otherwise read "answer a" as a
  // label, and an article is far more likely than a lower-case option label here. The noun is
  // case-insensitive by hand rather than with the `i` flag, because `i` would also make the marker
  // class match a-e.
  // The first arm is "option" or "choice" with the letter right behind it, where a capital "A"
  // cannot be an article ("Option A says the meeting moved"). The second is every noun, "is", "are"
  // or a colon allowed in between, which is where a quoted sentence can open with one.
  {
    name: "noun-then-letter",
    re: new RegExp(
      `\\b(?:[Oo]ptions?|[Cc]hoices?)\\s*[(\\[]?\\s*[A-E]${NOT_IN_TOKEN}` +
        `|\\b(?:[Oo]ptions?|[Cc]hoices?|[Aa]nswers?)\\s*(?:(?:is|are)\\s*|:\\s*)?[(\\[]?\\s*${labelLetter("E")}`,
      "u",
    ),
  },
  // option 2 · choice 3 · options 1 and 4. "answer" is left out: "the email answers 3 questions".
  { name: "noun-then-number", re: /\b(?:[Oo]ptions?|[Cc]hoices?)\s*(?:(?:is|are)\s*|:\s*)?[(\[]?\s*[1-5](?![A-Za-z0-9])/u },
  // the first option · the last option · the first two options · the above option
  {
    name: "ordinal-then-option",
    re: new RegExp(`\\b(?:${ORDINAL}|above|below)${COUNT}\\s+options?\\b`, "iu"),
  },
  // the first one · the second choice · the last answer — the same ordinal with a noun that is not
  // only an option's ("her first choice was the library", "the last item on the agenda").
  {
    name: "ordinal-loose",
    re: new RegExp(`\\b${ORDINAL}${COUNT}\\s+(?:ones?|choices?|answers?)\\b`, "iu"),
    needsAnswerContext: true,
  },
  // the option listed last · the choice at the top · the option above.
  // A bare ordinal after the noun needs its participle, because without one it is an adverb about
  // the Stimulus: "try the online option first", "she made that choice last semester". For the
  // same reason "at the end" and "at the start" do not count before "of" anything but the list:
  // "he makes his choice at the end of the week".
  {
    name: "option-then-position",
    re: /\b(?:option|choice)s?\s+(?:(?:that\s+)?(?:(?:is|are|was)\s+)?(?:listed|shown|given|presented|placed|appearing|appears|comes)\s+(?:first|second|third|fourth|last|at\s+the\s+(?:top|bottom|end|start)|above|below)|at\s+the\s+(?:top|bottom)|at\s+the\s+(?:end|start)(?!\s+of\s+(?!the\s+list\b))|above|below)\b/iu,
  },
  // (B) · [c] · (a) — a letter in parentheses or square brackets is a label wherever it stands.
  { name: "parenthesized-letter", re: /[(\[]\s*[A-Da-d]\s*[)\]]/u },
  // A is wrong · B contradicts the notice · C was never mentioned — the bare letter as the subject
  // of a verdict.
  {
    name: "letter-verdict",
    re: new RegExp(
      `${NOT_AFTER_LETTERED_NOUN}${NOT_AFTER_ARTICLE}${NOT_AFTER_LETTERED_LIST}${NOT_AFTER_TOKEN}[A-D]\\s+(?:is|are|was|were|isn't|aren't|wasn't|cannot|can't|contradicts?|misstates?|misreads?|reverses?|confuses?|distorts?|overstates?|ignores?|refers|mentions?|describes?|states?|says|fails?)\\b`,
      "u",
    ),
    needsAnswerContext: true,
  },
  // A: not mentioned in the talk — a letter and a colon opening a sentence.
  { name: "letter-colon", re: /(?:^|[.!?;\n])\s*[A-D]\s*:\s/u, needsAnswerContext: true },
  // B and D are incorrect · A, C · A or B — two letters joined. The answer-context requirement
  // keeps out "groups A and B" describing an experiment.
  {
    name: "letter-pair",
    re: new RegExp(
      `${NOT_AFTER_LETTERED_NOUN}${NOT_AFTER_ARTICLE}${NOT_AFTER_LETTERED_LIST}${NOT_AFTER_TOKEN}[A-D]${LETTER_JOIN}[A-D]${NOT_IN_TOKEN}`,
      "u",
    ),
    needsAnswerContext: true,
  },
  // choose C · pick (b) · selecting A
  {
    name: "choose-letter",
    re: new RegExp(
      `\\b(?:[Cc]hoos(?:e|es|ing)|[Cc]hose|[Pp]ick(?:s|ed|ing)?|[Ss]elect(?:s|ed|ing)?)\\s+${labelLetter("D")}`,
      "u",
    ),
  },
];

/** The pattern families `text` actually trips, answer-context requirement included. Exported so a
 * failing battery assertion can name the family rather than just report a boolean. */
export function matchingPositionReferencePatterns(text: string): string[] {
  const clauses = text.split(CLAUSE_BOUNDARY_RE);
  return POSITION_REFERENCE_PATTERNS.filter((pattern) =>
    pattern.needsAnswerContext
      ? clauses.some((clause) => pattern.re.test(clause) && ANSWER_CONTEXT_RE.test(clause))
      : pattern.re.test(text),
  ).map((pattern) => pattern.name);
}

/**
 * True when `text` points at an option by where it sits or what it is labelled rather than by what
 * it says. A bare "option" with no marker ("the other options", "all four options", "the option
 * about meeting at the gallery") does not match: it describes the option set or an option's
 * content, stays true under any order, and is the form the prompt asks for.
 *
 * A phrasing outside the families above is not caught, which is why the prompt specifies the
 * required form positively instead of relying on this detector alone.
 */
export function referencesOptionByPosition(text: string): boolean {
  return matchingPositionReferencePatterns(text).length > 0;
}

// --- The model-visible half of the same artifact -------------------------------------------------
// These strings are interpolated verbatim into both generators' remediation prompts and restated in
// both generation guides. They state a TARGET and name a forbidden class, and must never quote a
// gate number.

/** The positive specification: the ONE permitted way to point at an option. Stated first, and as a
 * minimal edit of what the model already writes, so "comply" is a deletion rather than a redesign. */
export const POSITION_REFERENCE_REQUIRED_FORM =
  "Point at an option only by what it says — for example \"the option about the parking lot\" or \"the one that says to move the meeting to Friday\" — or quote the option's own words. This is the only permitted form. Your draft usually already says what each option contains and merely hangs a position label in front of it; delete the label and keep the description.";

/** The forbidden class, named by example so there is no unnamed neighbour to drift into. Every
 * string here is asserted to be caught by `referencesOptionByPosition` (optionQuality.test.ts). */
export const POSITION_REFERENCE_FORBIDDEN_EXAMPLES: readonly string[] = [
  "option A",
  "Option (B)",
  "choice C",
  "option 2",
  "options A and C",
  "the first option",
  "the last option",
  "the first two options",
  "the second choice is wrong",
  "the first one is correct",
  "the option listed last",
  "the choice at the top",
  "the answer is B",
  "Answer: C",
  "(B) is correct",
  "A is wrong",
  "B and D are incorrect",
  "A: not mentioned",
  "choose C",
];

/** Strings in the REQUIRED form — permutation-invariant, and asserted NOT to be caught. Shipped in
 * the prompts as the "write it like this instead" half. */
export const POSITION_REFERENCE_REQUIRED_EXAMPLES: readonly string[] = [
  "the option about the parking lot",
  "the one that says to move the meeting to Friday",
  "the other options have no support in the text",
  "none of the four options is mentioned in the notice",
];

/** The whole instruction block, assembled once so both generators send the identical wording. */
export function positionReferenceInstruction(): string {
  return [
    "The server reshuffles each question's options before the Set is published, so anything that names an option's position or label will be wrong by the time a learner reads it.",
    POSITION_REFERENCE_REQUIRED_FORM,
    `Never write any of these, or a variant of one: ${POSITION_REFERENCE_FORBIDDEN_EXAMPLES.map((example) => `"${example}"`).join(", ")}.`,
    `Write it like this instead: ${POSITION_REFERENCE_REQUIRED_EXAMPLES.map((example) => `"${example}"`).join(", ")}.`,
  ].join(" ");
}

// ===========================================================================
// PART 2 — the option-length cue
// ===========================================================================
//
// A User who always picks the longest option should do no better than chance. optionLengthBiasFlags
// finds groups of Items whose keys are the strictly longest option more often than chance allows,
// and returns the excess for regeneration.

/** Whitespace-separated tokens that contain a letter or digit, so a stray dash is not a word. The
 * option-length word measure and both generators' word-count gates share this one definition. */
export function wordCount(text: string): number {
  return text
    .trim()
    .split(/\s+/u)
    .filter((token) => /\p{L}|\p{N}/u.test(token)).length;
}

export type OptionLengthMeasure = { readonly name: string; readonly of: (text: string) => number };

/**
 * The two length cues a User can read off option text without the Stimulus: characters and words.
 * Bounding one does not bound the other, so both are gated, each separately against its own exact
 * chance rate. A combined "longest by characters OR by words" predicate fires more often than either
 * alone, so measuring it against one cue's chance rate both flags chance-neutral Sets and bounds
 * each cue more loosely than intended.
 */
export const OPTION_LENGTH_MEASURES: readonly OptionLengthMeasure[] = [
  { name: "character length", of: (text) => text.length },
  { name: "word count", of: (text) => wordCount(text) },
];

type OptionLike = { readonly id: string; readonly text: string };

/** True when `optionId`'s option is the unique longest by `measure`; a tie for longest is false. */
export function isStrictlyLongestBy(
  measure: OptionLengthMeasure,
  options: readonly OptionLike[],
  optionId: string,
): boolean {
  const target = options.find((option) => option.id === optionId);
  if (target === undefined) return false; // a dangling correctOptionId is a different violation
  const values = options.map((option) => measure.of(option.text));
  const max = Math.max(...values);
  return measure.of(target.text) === max && values.filter((value) => value === max).length === 1;
}

/**
 * The exact chance rate of "this Item's key is the strictly longest option by `measure`" under the
 * null that the key is independent of option length: the share of the Item's own options that would
 * satisfy the predicate if they were the key. Derived from the option texts, so it needs no
 * calibration constant and holds for any option count (a Listening question has 3 or 4).
 *
 * It is `1/n` or 0, not always `1/n`: ties suppress the predicate, so an Item whose two longest
 * options are equally long has a chance rate of 0 on that measure, and the two measures can give the
 * same Item different rates.
 */
export function neutralProbability(measure: OptionLengthMeasure, options: readonly OptionLike[]): number {
  if (options.length === 0) return 0;
  return options.filter((option) => isStrictlyLongestBy(measure, options, option.id)).length / options.length;
}

/** P(X >= k) for X ~ PoissonBinomial(ps): the exact distribution of "how many of this group's keys
 * are the strictly longest option" under the null, given each Item's own chance rate. Exact rather
 * than a normal approximation because the groups that matter most are small, which is where a
 * normal approximation is worst. O(n²) in the group size. */
export function tailAtLeast(probabilities: readonly number[], k: number): number {
  let distribution = [1];
  for (const p of probabilities) {
    const next = new Array<number>(distribution.length + 1).fill(0);
    for (let i = 0; i < distribution.length; i += 1) {
      next[i]! += distribution[i]! * (1 - p);
      next[i + 1]! += distribution[i]! * p;
    }
    distribution = next;
  }
  return distribution.slice(k).reduce((sum, value) => sum + value, 0);
}

export type OptionBiasSample = {
  /** `"<module>/<taskType>/<stimulusId>"`, as both generators build it; grouping reads the module and
   * Task Type from it. */
  readonly label: string;
  readonly id: string;
  readonly options: readonly OptionLike[];
  readonly correctOptionId: string;
};

export type OptionBiasFlag = {
  readonly id: string;
  readonly label: string;
  /** Counts, group names and measure names only — never Item text. It can reach `job.error`, which
   * the client displays, through a verify-exhaustion error, and Set content never goes into an
   * error or a log. */
  readonly detail: string;
};

// --- gate-only tolerances (never model-visible; see this file's header) ---------------------------

/**
 * The effect-size bound: a group is over its ceiling when its count of strictly-longest keys exceeds
 * this multiple of its expected count under the null, per measure. A flag needs this AND the tail
 * bound (NEUTRAL_TAIL_ALPHA). The tail is the stricter of the two at every group size a Set produces
 * (this bound starts to bind only at about 70–100 Items), so this multiplier rarely decides WHETHER
 * a group is flagged. It decides HOW MUCH is remediated: a flagged group gives up
 * `hits - floor(expected * this)` Items, so a remediated group settles near this multiple of chance.
 */
const NEUTRAL_MARGIN_MULTIPLIER = 1.4;

/**
 * The noise bound: a group is flagged only when its count is also implausible under its own exact
 * null, P(at least this many | chance) < this. Without it small groups would fire constantly: 3 of 4
 * four-option keys being longest happens 5.1% of the time by chance. It is what makes the
 * per-module and per-option-count groups affordable.
 *
 * The floor is detectability: four 4-option Items whose keys are all longest have a null
 * probability of 0.25^4 ≈ 0.0039, so a value at or below that cannot see them. The ceiling is the
 * false-positive budget: every flag on a chance-neutral Set buys rewrite calls, and a larger value
 * flags more of them (optionQuality.test.ts bounds the rate). At 0.005 the gate would miss a real
 * cue on a published Reading Set, `rd-6d02b750`, whose Daily Life keys are longest by characters in
 * 8 of 13 questions (P ≈ 0.0056).
 */
const NEUTRAL_TAIL_ALPHA = 0.01;

/**
 * The groups each measure is tested over; an Item is flagged if any group containing it is flagged.
 *
 * A small group cannot be held near chance, because its tolerated share is set by the tail bound,
 * and that is a property of sample size rather than calibration: four 4-option Items tolerate 3 of 4
 * keys longest, twenty tolerate 10 of 20, and tightening that floods chance-neutral Sets with false
 * positives. So the levels bound every population a User actually answers, each tested whole:
 *
 * - "task-type": a Set's questions of one Task Type.
 * - "taker-path": `router+lowerModule` and `router+upperModule`. A Simulation takes the Router Module
 *   and exactly one second module (moduleRouter.ts), so these are the two populations a Simulation
 *   answers; Router Module Items belong to both.
 * - "module": the Router Module is the whole scored population of every Reading and Listening Drill
 *   (both Drills queue `set.router` only), and a second module is a Simulation's second timed block.
 * - "module+task-type": what a single-Task-Type Drill answers (`router ∩ taskType`).
 * - "the whole Set".
 * - "module+task-type+option-count": a Listening question has 3 or 4 options, so a concentrated
 *   4-option subgroup could otherwise hide under a ceiling raised by 3-option Items' higher chance
 *   rate.
 *
 * Groups with identical membership are tested once, so an option-count-uniform Set pays for the fine
 * split only where it splits something. Level order decides only which name a de-duplicated group
 * reports.
 */
const GROUP_LEVELS = [
  "task-type",
  "taker-path",
  "module",
  "module+task-type",
  "the whole Set",
  "module+task-type+option-count",
] as const;

/** The group name(s) a sample belongs to at one level. Only "taker-path" returns more than one: a
 * Router Module item is answered on BOTH paths, so it belongs to both groups. */
function groupKeysFor(level: (typeof GROUP_LEVELS)[number], sample: OptionBiasSample): string[] {
  const [moduleName = "", taskType = sample.label] = sample.label.split("/");
  switch (level) {
    case "task-type":
      return [taskType];
    case "taker-path":
      return moduleName === "router"
        ? ["router+lowerModule", "router+upperModule"]
        : [`router+${moduleName}`];
    case "module":
      return [moduleName];
    case "module+task-type":
      return [`${moduleName}/${taskType}`];
    case "the whole Set":
      return ["the whole Set"];
    case "module+task-type+option-count":
      return [`${moduleName}/${taskType}/${sample.options.length}-option`];
  }
}

/** The module segment of a sample's label — `"router"`, `"lowerModule"`, `"upperModule"`. */
function moduleOf(sample: OptionBiasSample): string {
  return sample.label.split("/")[0] ?? "";
}

/**
 * Which of a flagged group's hits to remediate this round, when only `excess` of them are needed.
 *
 * Each draw comes from the module with the highest share of hits still undrawn (undrawn hits over
 * that module's members in the group), recomputed after every draw. Taking hits in traversal order
 * would leave the residual in the last-traversed module, because the loop stops as soon as no group
 * flags; a plain rotation equalises the count drawn per module rather than the share left, so a
 * small module keeps a high share. This only reorders: the same `excess` is drawn either way.
 * optionLengthBiasFlags's round-robin does the same job across groups.
 */
function excessAcrossModules(
  hits: readonly OptionBiasSample[],
  excess: number,
  members: readonly OptionBiasSample[],
): OptionBiasSample[] {
  const byModule = new Map<string, OptionBiasSample[]>();
  for (const hit of hits) {
    const list = byModule.get(moduleOf(hit));
    if (list) list.push(hit);
    else byModule.set(moduleOf(hit), [hit]);
  }
  const sizeByModule = new Map<string, number>();
  for (const member of members) sizeByModule.set(moduleOf(member), (sizeByModule.get(moduleOf(member)) ?? 0) + 1);

  const drawn: OptionBiasSample[] = [];
  const cursors = new Map<string, number>();
  while (drawn.length < excess) {
    let pick: string | undefined;
    let pickShare = -1;
    for (const [moduleName, queue] of byModule) {
      const cursor = cursors.get(moduleName) ?? 0;
      if (cursor >= queue.length) continue;
      const share = (queue.length - cursor) / (sizeByModule.get(moduleName) ?? queue.length);
      if (share > pickShare) { pickShare = share; pick = moduleName; }
    }
    if (pick === undefined) break;
    const cursor = cursors.get(pick) ?? 0;
    drawn.push(byModule.get(pick)![cursor]!);
    cursors.set(pick, cursor + 1);
  }
  return drawn;
}

/**
 * Every MCQ-shaped Item in one Set, in traversal order, in; the Items to remediate this round out.
 *
 * 1. Remediable, never blocking: this returns Items to fix, never a reason to discard the run.
 * 2. The cap defers, it never skips: the selection is recomputed from the current Set every verify
 *    round, with no mark-and-skip state, so an Item left out by `cap` is picked up next round. `cap`
 *    takes a round-robin prefix across offending groups so one group cannot starve another.
 * 3. Only the excess is flagged: a group over its ceiling contributes only as many Items as bring it
 *    back under its own effect-size ceiling, so a marginal group does not send every hit for
 *    regeneration.
 */
export function optionLengthBiasFlags(samples: readonly OptionBiasSample[], cap: number): OptionBiasFlag[] {
  if (samples.length === 0 || cap <= 0) return [];

  const offending: { readonly detailByItem: Map<string, OptionBiasFlag>; readonly queue: OptionBiasSample[] }[] = [];
  const seenMembership = new Set<string>();

  for (const level of GROUP_LEVELS) {
    const groups = new Map<string, OptionBiasSample[]>();
    for (const sample of samples) {
      for (const key of groupKeysFor(level, sample)) {
        const list = groups.get(key);
        if (list) list.push(sample);
        else groups.set(key, [sample]);
      }
    }
    for (const [groupName, members] of groups) {
      const membership = members.map((member) => member.id).join(",");
      if (seenMembership.has(membership)) continue;
      seenMembership.add(membership);

      for (const measure of OPTION_LENGTH_MEASURES) {
        const hits = members.filter((member) => isStrictlyLongestBy(measure, member.options, member.correctOptionId));
        const probabilities = members.map((member) => neutralProbability(measure, member.options));
        const expected = probabilities.reduce((sum, p) => sum + p, 0);
        const effectCeiling = expected * NEUTRAL_MARGIN_MULTIPLIER;
        if (hits.length <= effectCeiling) continue;
        if (tailAtLeast(probabilities, hits.length) >= NEUTRAL_TAIL_ALPHA) continue;

        const excess = Math.max(1, hits.length - Math.floor(effectCeiling));
        const queue = excessAcrossModules(hits, excess, members);
        const detailByItem = new Map<string, OptionBiasFlag>(
          queue.map((item) => [
            item.id,
            {
              id: item.id,
              label: item.label,
              detail: `within "${groupName}", ${hits.length} of ${members.length} answer keys are the strictly longest option by ${measure.name} among their own choices (an exploitable cue: a test taker can beat chance by always picking the longest) — rewrite this item's options so length alone no longer signals the key`,
            },
          ]),
        );
        offending.push({ detailByItem, queue });
      }
    }
  }
  if (offending.length === 0) return [];

  const selected: OptionBiasFlag[] = [];
  const chosen = new Set<string>();
  const cursors = offending.map(() => 0);
  let progressed = true;
  while (selected.length < cap && progressed) {
    progressed = false;
    for (let i = 0; i < offending.length && selected.length < cap; i += 1) {
      const group = offending[i]!;
      while (cursors[i]! < group.queue.length) {
        const candidate = group.queue[cursors[i]!]!;
        cursors[i] = cursors[i]! + 1;
        if (chosen.has(candidate.id)) continue; // already drawn from another group's queue
        chosen.add(candidate.id);
        selected.push(group.detailByItem.get(candidate.id)!);
        progressed = true;
        break;
      }
    }
  }
  return selected;
}
