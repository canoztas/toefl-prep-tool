import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isStrictlyLongestBy,
  matchingPositionReferencePatterns,
  neutralProbability,
  optionLengthBiasFlags,
  OPTION_LENGTH_MEASURES,
  POSITION_REFERENCE_FORBIDDEN_EXAMPLES,
  POSITION_REFERENCE_PATTERNS,
  POSITION_REFERENCE_REQUIRED_EXAMPLES,
  POSITION_REFERENCE_REQUIRED_FORM,
  positionReferenceInstruction,
  referencesOptionByPosition,
  tailAtLeast,
  wordCount,
  type OptionBiasSample,
} from "../src/services/optionQuality.js";

// The position-reference detector and the model-visible instruction are one artifact
// (optionQuality.ts, part 1), pinned against each other here: a phrasing added to the prompt but not
// the detector, or one the detector catches but the prompt never warns about, fails this file.

/** Seven basic slot references: an option noun with a letter or a number, or an ordinal before
 * "option". */
const BASIC_SLOT_REFERENCES = [
  "The polite reply is the one about speeding up, that is, option B.",
  "The answer is option 1.",
  "Option 2 is the correct answer.",
  "Option A is correct.",
  "Choice C is not supported by the passage.",
  "The first option is the right one.",
  "The second option contradicts the passage.",
];

/** Slot references in shapes other than the basic "option X", one or more per family. */
const OTHER_SLOT_REFERENCE_SHAPES = [
  // an ordinal with "one", "choice" or "answer" and no "option"
  "The correct answer is the first one.",
  "The first one is the correct reply.",
  "The second choice is wrong.",
  "The third answer is the right one.",
  "The last one contradicts the notice.",
  // last / final / first N / above + "option"
  "The last option contradicts the passage.",
  "The final option is the right one.",
  "The first two options have nothing to do with the passage.",
  "The above option is the right one.",
  "The latter option is never brought up.",
  // the position after the noun
  "The option listed last is the right one.",
  "The choice at the top is the right one.",
  "The option shown first is about the parking lot.",
  "The choice that comes last misreads the schedule.",
  "The options below all misread the schedule.",
  // bracketed labels, and more than one label
  "Option (B) is the right one.",
  "Option [C] is never brought up.",
  "Options A and C both misread the notice.",
  "Choices B, C and D have no support.",
  // a number for a label
  "option 3 misreads the notice.",
  "Options 1 and 4 have no support.",
  "Choice (2) is the right one.",
  // a bare label after "answer"
  "The answer is (B).",
  "The correct answer is A.",
  "Answer: B",
  "The answers are B and D.",
  // the label as what to choose
  "So choose C.",
  "A careful reader picks B, since the rest have no support.",
  "Selecting A is the mistake here.",
];

/** Further slot references: more ordinals and position words, the phrasings a model reaches for when
 * told not to name a slot, and labels at the edges of a sentence. */
const FURTHER_SLOT_REFERENCES = [
  "The 2nd option is the right one.",
  "the topmost option is right.",
  "The bottom option misreads the schedule.",
  "The preceding option is about the parking lot.",
  "The fourth option is never brought up.",
  "The fifth option is never brought up.",
  "The answer should be option 4.",
  "The right reply is option D.",
  "Option E is never brought up.",
  "Option D fits the notice.",
  "The correct answer is C, and the rest do not fit.",
  "The last two options both misread the notice.",
  "The first  option is the right one.",
  "Option  B is the right one.",
  // The remediation instruction's own pull: told "never a slot or letter", a model reaches for these
  // first, which is why the detector and the prompt are designed together.
  "The correct answer is the first one; the rest do not fit.",
  "The last three choices are wrong.",
  "The first two answers both misread the notice.",
  "The former choice is correct and the latter one is not.",
  "The choice presented first is the right one.",
  "The option that is listed second misreads the schedule.",
  "The option at the end of the list is the right one.",
  "The choice given above is the right one.",
  "The option above is the right one.",
];

/** Ordinary prose describing a transcript, which a Listening Explanation must cite, and transcripts
 * enumerate things. This is the expensive false positive: the phrase is legitimately not about an
 * option, so a rewrite cannot remove it, and the Item would re-flag every round until the verify
 * budget is gone. */
const TRANSCRIPT_DESCRIBING_PROSE = [
  "The third student never speaks.",
  "The second suggestion is accepted.",
  "The first speaker mentions the cost.",
  "The second experiment gave the opposite result.",
  "The third sample was contaminated.",
  "The first hypothesis was overturned.",
  "The second location is more convenient.",
  "The first time slot does not suit her.",
  "The first step is to prepare the equipment.",
  "The second problem appears in the second half.",
  "The third reason is never mentioned.",
  "The first example is about migration.",
  "The second experiment has to be repeated.",
  "The first event takes place on Saturday.",
  "The professor covers the first topic and then returns to the second.",
  "The last question comes from a graduate student.",
  "The last part is a question-and-answer session.",
  "Of the two buses, the first one leaves at nine and the last one leaves at noon.",
  "Her first choice was the library.",
  "A and B are the two wings of the library.",
  "Sample A was heated and sample B was cooled.",
];

/** Set-wide phrasings, which are the required form: "option" with a quantifier and no marker stays
 * true under any order. */
const SET_WIDE_PROSE = [
  "All four options mention a time.",
  "The other options have no support in the text.",
  "None of the four options is mentioned in the notice.",
  "Either option would be a guess.",
  "One of the options mentions the parking lot.",
  "Every option mentions a time.",
  "Another option describes the weather.",
  "The only answer that fits comes from the second paragraph.",
  "Which option is closest to the passage?",
  "The remaining options are never mentioned.",
  "The three wrong options each misread the schedule.",
  "Each of the other choices contradicts the notice.",
  "Both of the other choices are wrong.",
];

/** Must not match: the required form itself, ordinals that count something other than an option, and
 * English an Explanation quotes right after an answer word. */
const MUST_NOT_MATCH = [
  "The option about the parking lot is wrong.",
  "The option about meeting at the gallery does not answer the question.",
  "The one that says to move the meeting to Friday is correct.",
  "The other options respond to broken equipment, a noon meeting and a late train.",
  "Options that mention a specific number are easy to misread.",
  "The correct choice describes a different event.",
  'The notice says "Saturday morning volunteer sign-up now open" and gives the meeting time and place.',
  "The first paragraph describes the leaf structure of desert plants.",
  "The reason mentioned first is not the main point.",
  "The second reason has nothing to do with this question.",
  "The third step does not affect the answer.",
  "The best answer is Carl's suggestion to book early.",
  "The correct answer is Building C.",
  "The answer is Dr. Evans.",
  // The trap NOT_AN_ARTICLE exists for: an Explanation quoting an English line right after an answer
  // word, where the quote's own first word would otherwise read as an option label.
  'The answer is "A new station stop was added midweek at Fernbrook Junction".',
  "The answer is A new station stop was added midweek at Fernbrook Junction.",
  "The answer is an important detail about the schedule.",
  "The answer is a detail about the schedule.",
];

function falsePositivesIn(phrases: readonly string[]): { phrase: string; firedOn: string[] }[] {
  return phrases
    .filter((phrase) => referencesOptionByPosition(phrase))
    .map((phrase) => ({ phrase, firedOn: matchingPositionReferencePatterns(phrase) }));
}

describe("referencesOptionByPosition — slot references and the prose around them", () => {
  it("catches an option noun with a letter or a number, and an ordinal before \"option\"", () => {
    const missed = BASIC_SLOT_REFERENCES.filter((phrase) => !referencesOptionByPosition(phrase));
    expect(missed).toEqual([]);
  });

  it("catches slot references without \"option\", with the position after the noun, bracketed, numbered, or as what to choose", () => {
    const missed = OTHER_SLOT_REFERENCE_SHAPES.filter((phrase) => !referencesOptionByPosition(phrase));
    expect(missed).toEqual([]);
  });

  it("catches further ordinals, position words and the paraphrases a model reaches for", () => {
    const missed = FURTHER_SLOT_REFERENCES.filter((phrase) => !referencesOptionByPosition(phrase));
    expect(missed).toEqual([]);
  });

  it("does not fire on the required form, on an ordinal that counts something else, nor on a quoted English line", () => {
    expect(falsePositivesIn(MUST_NOT_MATCH)).toEqual([]);
  });

  it("does not fire on prose describing a transcript — the false positive a rewrite cannot remove", () => {
    expect(falsePositivesIn(TRANSCRIPT_DESCRIBING_PROSE)).toEqual([]);
  });

  it("does not fire on set-wide quantifier phrasings", () => {
    expect(falsePositivesIn(SET_WIDE_PROSE)).toEqual([]);
  });
});

/** One phrase per family that no other family catches, so deleting a family fails here by name. */
const SOLE_FAMILY_PHRASES: Record<string, string> = {
  "noun-then-letter": "option A",
  "noun-then-number": "option 2",
  "ordinal-then-option": "the first option",
  "ordinal-loose": "the first one is correct",
  "option-then-position": "the option listed last",
  "parenthesized-letter": "(B) is correct",
  "letter-verdict": "A is wrong",
  "letter-colon": "A: not mentioned",
  "letter-pair": "A and C, both wrong",
  "choose-letter": "choose C",
};

/** Several phrasings per family, each asserted to trip THAT family, whatever else it trips. */
const FAMILY_PHRASES: Record<string, readonly string[]> = {
  "noun-then-letter": [
    "Option B fits the notice.", "choice C", "Choices A and D", "the answer is B", "The answers are A and C.",
    "Answer: C", "Option (B", "Option [D] fits.", "Option A says the meeting moved.", "Choice A mentions parking.", "the answer is A because the notice says so",
    "The answer is A, since the notice says so.", "The answer is A and nothing else.", "The answer is E.",
  ],
  "noun-then-number": ["Option 1 fits the notice.", "choice 3", "options 1 and 4", "Option (2) fits.", "the options are 2 and 5", "Choice: 4"],
  "ordinal-then-option": [
    "the last option", "The final option fits.", "the first two options", "the last three options", "the 3rd option",
    "the latter option", "the former option", "the above options", "the below option", "The bottommost option fits.",
  ],
  "ordinal-loose": [
    "the second choice is wrong", "The last one is incorrect.", "The first two answers fit the notice.",
    "The final choice is the correct reply.", "The top one is never mentioned.", "The latter one is false.",
  ],
  "option-then-position": [
    "the choice at the top", "the option at the bottom", "the options listed first", "the choice that is shown second",
    "the option placed third", "the choice appearing fourth", "the option that appears last", "the option above",
    "the choices below", "the option given at the end", "the choice at the start", "the choice at the end of the list",
  ],
  "parenthesized-letter": ["(A)", "[c]", "( d )", "so (b) fits the notice", "The talk rules out (a), (c) and (d)."],
  "letter-verdict": [
    "B is correct.", "C was never mentioned.", "D contradicts the notice.", "A misreads the schedule, so it is wrong.",
    "Neither B nor D is correct.", "So A is wrong.", "B isn't supported, which makes it wrong.", "C says the opposite, so it is incorrect.",
  ],
  "letter-colon": ["A: not mentioned in the talk.", "The speaker only gives the time. B: contradicts the talk.", "C: correct, because the notice says so."],
  "letter-pair": ["B and D are incorrect", "A, C are wrong.", "A or B would be wrong.", "A & D are distractors.", "The wrong ones are B, C and D."],
  "choose-letter": [
    "Pick B.", "pick C instead", "picked D", "chose A", "A careful reader chooses C.", "selecting A", "Select D, which fits the notice.",
    "choose A because the notice says so",
  ],
};

describe("matchingPositionReferencePatterns — family by family", () => {
  const familyNames = POSITION_REFERENCE_PATTERNS.map((pattern) => pattern.name);

  it("every family has cases here, so a new family cannot arrive untested", () => {
    expect(Object.keys(SOLE_FAMILY_PHRASES).sort()).toEqual([...familyNames].sort());
    expect(Object.keys(FAMILY_PHRASES).sort()).toEqual([...familyNames].sort());
  });

  it.each(Object.entries(SOLE_FAMILY_PHRASES))("%s is the only family that catches \"%s\"", (name, phrase) => {
    expect(matchingPositionReferencePatterns(phrase)).toEqual([name]);
  });

  it.each(Object.entries(FAMILY_PHRASES))("%s catches each of its phrasings", (name, phrases) => {
    const missed = phrases.filter((phrase) => !matchingPositionReferencePatterns(phrase).includes(name));
    expect(missed).toEqual([]);
  });
});

/** The four arms that name an option by ordinal or bare letter alone, each with the same phrase shape
 * in a sentence that is not about the answer and in one that is. */
const ANSWER_CONTEXT_PAIRS: [family: string, description: string, verdict: string][] = [
  ["ordinal-loose", "The first one leaves at nine.", "The first one is wrong."],
  ["letter-verdict", "A is the larger of the two halls.", "A is wrong."],
  ["letter-colon", "A: Yes, within a week.", "A: not mentioned in the talk."],
  ["letter-pair", "A and B were compared for six weeks.", "A and B are incorrect."],
];

describe("matchingPositionReferencePatterns — the answer-context requirement", () => {
  it("covers exactly the families that carry the requirement", () => {
    const required = POSITION_REFERENCE_PATTERNS.filter((pattern) => pattern.needsAnswerContext).map((pattern) => pattern.name);
    expect(ANSWER_CONTEXT_PAIRS.map(([family]) => family).sort()).toEqual([...required].sort());
  });

  it.each(ANSWER_CONTEXT_PAIRS)("%s leaves \"%s\" alone and catches \"%s\"", (family, description, verdict) => {
    expect(matchingPositionReferencePatterns(description)).toEqual([]);
    expect(matchingPositionReferencePatterns(verdict)).toContain(family);
  });

  it("takes the context from the phrase's own sentence, not from a neighbouring one", () => {
    expect(falsePositivesIn([
      "The first one leaves at nine. The correct answer is the nine o'clock bus.",
      "A is the larger of the two halls; the correct reply says so.",
      "The speaker lists two shuttles, and the first one leaves at nine!\nThe other options are wrong.",
      "Is the first one free? The answer about the fee says it is not.",
    ])).toEqual([]);
  });

  it("reads a sentence whole, commas included", () => {
    expect(matchingPositionReferencePatterns("The first one, about parking, is wrong.")).toEqual(["ordinal-loose"]);
    expect(matchingPositionReferencePatterns("A, which is about parking, contradicts the notice, so A is wrong.")).toContain("letter-verdict");
  });

  it("recognises each way a sentence says it is about the answer", () => {
    const verdicts = [
      "The first one is correct.", "The first one is incorrect.", "The first one is wrong.", "The first one is the answer.",
      "The first one is the key.", "The first one is keyed.", "The first one is a distractor.", "The first one contradicts the talk.",
      "The first one is unsupported.", "The first one is irrelevant.", "The first one is not mentioned.", "The first one is not stated.",
      "The first one is not supported.", "The first one was never mentioned.", "The first one is right.", "The first one is true.",
      "The first one is false.",
    ];
    expect(verdicts.filter((phrase) => !matchingPositionReferencePatterns(phrase).includes("ordinal-loose"))).toEqual([]);
  });

  it("does not take \"key\" before a noun for the answer key", () => {
    expect(falsePositivesIn([
      "The key detail is that the first one leaves at nine.",
      "The key phrase is that A and B were compared.",
    ])).toEqual([]);
  });

  it("needs no answer context for a family that names the option noun, a bracket or a choosing verb", () => {
    const unconditional = ["option A", "option 2", "the first option", "the option listed last", "(B)", "choose C"];
    expect(unconditional.filter((phrase) => !referencesOptionByPosition(phrase))).toEqual([]);
  });
});

/** Capital letters that name the Stimulus's own things, each in a sentence that is about the answer,
 * so only the LETTERED_NOUN and article guards keep the bare-letter arms off them. */
const LETTERED_THINGS_IN_ANSWER_SENTENCES = [
  "Plan B is cheaper, so the correct answer is the one about saving money.",
  "The speaker says plan B is cheaper, so the correct answer is the one about saving money.",
  "Vitamin C is never mentioned in the talk.",
  "Hall A was closed, which is why the option about moving rooms is correct.",
  "The announcement says Hall B is the old room, so the reply about the service desk is wrong.",
  "Section C describes the refund policy, so the answer is the one about receipts.",
  "Groups A and B were compared, so the answer about a control group is correct.",
  "The talk says groups A and B were compared, which the wrong options ignore.",
  "Rooms A, B and C are wrong for the event, according to the notice.",
  "Samples A and B are not mentioned again after the first trial.",
  "Getting an A is not mentioned as a requirement.",
  "Whether she earns an A or B is not mentioned.",
  "The student needs a B or C to pass, so the answer about failing is wrong.",
];

/** Position words beside an option noun that describe the Stimulus, inside a sentence that is about
 * the answer. Common in this app's own content: advising conversations and campus directions. */
const POSITION_WORDS_ABOUT_THE_STIMULUS = [
  "The correct answer is that the advisor suggests trying the online option first.",
  "The student made that choice last semester, so the answer about switching majors is wrong.",
  "He must make his choice at the end of the week, which is why the Friday answer is correct.",
  "She has to state her choice at the start of the term, so the answer about waiting is wrong.",
  "The correct answer is that the woman turns at the middle intersection.",
  "The correct description is the fossil in the case on the far right.",
  "The answer refers to the notes he left in the cabinet on the left.",
  "What does not fit is the top drawer.",
  "The correct answer is that he sat in the front row.",
  "The correct answer is that the last bus leaves at nine.",
];

describe("referencesOptionByPosition — lettered things, and words that only look like references", () => {
  it("does not fire on Plan B, Hall A, groups A and B or a grade, even in a sentence about the answer", () => {
    expect(falsePositivesIn(LETTERED_THINGS_IN_ANSWER_SENTENCES)).toEqual([]);
  });

  it("still catches the same verdicts once the noun is gone", () => {
    const labels = [
      "B is cheaper, so the correct answer is the one about saving money.",
      "C is never mentioned in the talk.",
      "A and B were compared, so the answer about a control group is correct.",
      "A, B and C are wrong for the event, according to the notice.",
    ];
    expect(labels.filter((phrase) => !referencesOptionByPosition(phrase))).toEqual([]);
  });

  it("does not fire on a position word that describes the Stimulus inside an answer sentence", () => {
    expect(falsePositivesIn(POSITION_WORDS_ABOUT_THE_STIMULUS)).toEqual([]);
  });

  it("still catches those words when they place an option", () => {
    const anchored = [
      "The option listed first is correct.", "The choice at the end is wrong.", "The choice at the end of the list is wrong.",
      "The option at the top is the right one.", "The last option is wrong.", "The top one is the correct reply.",
    ];
    expect(anchored.filter((phrase) => !referencesOptionByPosition(phrase))).toEqual([]);
  });
});

/** A bare option letter as the subject of a verdict, with no option noun: the shuffle relabels the
 * options, so each of these names a different option than the key once the Set publishes. */
const BARE_LETTER_LABELS = [
  "(B) is correct because the notice mentions the parking lot.",
  "C is the correct answer because the speaker says the event is postponed.",
  "B is wrong; the speaker never says that.",
  "A: not mentioned in the passage.",
  "A is the key.",
  "(D) contradicts the passage.",
  // The same forms after clause punctuation, mid-Explanation.
  "The notice mentions the parking lot, so (B) is correct.",
  "The other statements do not fit; C is the correct answer.",
  "The speaker only mentions the time. B: contradicts the talk.",
  // Lower case and square brackets.
  "(b) is wrong, because the passage never says so.",
  "[C] is the right one.",
  // After a word rather than punctuation, and bracketed anywhere.
  "Therefore B is correct.",
  "Of these, (c) is never brought up.",
  "So (b): the passage does not say so.",
  // Two letters in one verdict.
  "A and C are both distractors.",
  "A, C are wrong.",
  "B and D are incorrect.",
  // A list of letters, a letter in parentheses with no verdict beside it, and the letter as what to
  // choose.
  "A, B and D contradict the conversation or are never mentioned.",
  "(b)(c)(d) have no support in the passage.",
  "(b) is only a supporting detail, and (c) is about the app's reliability, which the passage never rates.",
  "The passage gives no legal reply deadline (b), no automatic merge (c) and no missing record (d).",
  "The restorer says animal glue is reversible, so choose (a).",
  "Pick B; the rest do not fit.",
  "B misreads the situation as dropping the class, and C is irrelevant.",
];

/** Single capitals that are not option labels: English the Explanation quotes, a CEFR level, a name
 * with a letter in it, an id, a possessive, and Explanations about a Stimulus that letters its own
 * rooms and seats. */
const LETTER_LOOKALIKES = [
  "A student asked about the deadline.",
  'The speaker says "A student asked about the deadline".',
  "This is B2-level vocabulary.",
  "C1 is the correct level for this word.",
  "The word is correct at CEFR B1.",
  "The answer is B2-level vocabulary.",
  "The answer is C1.",
  "Options A1 and A2 are the levels the notice lists.",
  "They switch to Plan B because the room is too small.",
  "Taking vitamin C is the correct advice.",
  "The stem of q-A is wrong about the schedule.",
  "Item q-A1 is wrong about the schedule.",
  "Room 2B is the correct room, and it opens at nine.",
  "Speaker B's point is the correct one.",
  'The FAQ reads "Q: Can I return it? A: Yes, within a week".',
  'The list reads "A, B and C are due Friday".',
  "The professor splits the subjects into groups A and B, with opposite results.",
  "Few students earned an A.",
  "The passenger asks to switch to a window seat, and 6B is free, so the reply agreeing is correct.",
  'The timetable note says "A new station stop was added midweek at Fernbrook Junction" and marks it "(new stop)", so the new stop is Fernbrook Junction.',
  'The "Fixed" section says "A login bug ... has been fixed in this latest update", so the answer is the login problem.',
  "The announcement moves the class to Baxter Hall 220, and Hall B 104 is the old room, so the answer naming it is wrong.",
  "The announcement says the original room cannot hold everyone, so the class moves to Hall B.",
];

/** An option pointed at by quoting its own words, which the required form allows. */
const QUOTED_OPTION_TEXT = [
  'The option that says "A new stop was added" is correct.',
  'The reply "Sure, no problem" is the only one that answers the request.',
  'The answer "Be there at nine" is correct, and "Call the office" is wrong.',
  'The correct answer is "B vitamins are added to the flour".',
  'The option "Choose a quieter room" is correct.',
];

describe("referencesOptionByPosition — a bare option letter", () => {
  it("catches a letter that leads a sentence or is the subject of a verdict, bracketed or not", () => {
    const missed = BARE_LETTER_LABELS.filter((phrase) => !referencesOptionByPosition(phrase));
    expect(missed).toEqual([]);
  });

  it("does not fire on quoted English, a CEFR level, a lettered name, an id or a possessive", () => {
    expect(falsePositivesIn(LETTER_LOOKALIKES)).toEqual([]);
  });

  it("does not fire on an option's own words in quotation marks", () => {
    expect(falsePositivesIn(QUOTED_OPTION_TEXT)).toEqual([]);
  });

  it("tells a label from the article \"A\" by the word that follows it", () => {
    const article = [
      "the answer is A new station stop was added",
      "Her answer: A week from Friday.",
      "The best choice: A quieter room on the second floor.",
      "They choose A new topic for the project.",
    ];
    expect(falsePositivesIn(article)).toEqual([]);
    const label = [
      "the answer is A because the notice says so",
      "The answer is A since the notice says so.",
      "The answer is A as the notice says.",
      "The answer is A and the rest have no support.",
      "The answer is A or possibly the one about parking.",
      "The answer is A not the one about parking.",
      "Option A is the reply that fits.",
      "The answer is A.",
      "They choose A because it is shorter.",
    ];
    expect(label.filter((phrase) => !referencesOptionByPosition(phrase))).toEqual([]);
  });
});

describe("the detector and the remediation prompt are one artifact", () => {
  it("every forbidden example the prompt names is caught by the detector, standing alone", () => {
    // Standing alone is the strict form: several examples carry their own answer word ("the first
    // one is correct", "A is wrong") because their families fire only in a sentence about the
    // answer, so no surrounding sentence is lent to them here.
    const uncaught = POSITION_REFERENCE_FORBIDDEN_EXAMPLES.filter((example) => !referencesOptionByPosition(example));
    expect(uncaught).toEqual([]);
  });

  it("the forbidden examples between them exercise every family", () => {
    const exercised = new Set(POSITION_REFERENCE_FORBIDDEN_EXAMPLES.flatMap((example) => matchingPositionReferencePatterns(example)));
    expect([...exercised].sort()).toEqual(POSITION_REFERENCE_PATTERNS.map((pattern) => pattern.name).sort());
  });

  // The list is pinned exactly, so dropping an example from the prompt fails here rather than
  // leaving the suite green.
  it("the forbidden list is exactly this, so an entry cannot be quietly dropped from the prompt", () => {
    expect([...POSITION_REFERENCE_FORBIDDEN_EXAMPLES]).toEqual([
      "option A", "Option (B)", "choice C", "option 2", "options A and C",
      "the first option", "the last option", "the first two options",
      "the second choice is wrong", "the first one is correct",
      "the option listed last", "the choice at the top",
      "the answer is B", "Answer: C", "(B) is correct",
      "A is wrong", "B and D are incorrect", "A: not mentioned", "choose C",
    ]);
  });

  it("every required-form example the prompt offers is accepted by the detector", () => {
    const wronglyCaught = POSITION_REFERENCE_REQUIRED_EXAMPLES.filter((example) => referencesOptionByPosition(example));
    expect(wronglyCaught).toEqual([]);
  });

  it("the instruction ships both lists, and states the required form before the ban", () => {
    const instruction = positionReferenceInstruction();
    for (const example of POSITION_REFERENCE_FORBIDDEN_EXAMPLES) expect(instruction).toContain(`"${example}"`);
    for (const example of POSITION_REFERENCE_REQUIRED_EXAMPLES) expect(instruction).toContain(`"${example}"`);
    // A bare prohibition pushes the model into unnamed paraphrases, so the permitted form comes
    // first, stated as a form rather than as an absence.
    expect(instruction).toContain("the only permitted form");
    expect(instruction).toContain("Never write any of these");
    expect(instruction.indexOf("the only permitted form")).toBeLessThan(instruction.indexOf("Never write any of these"));
  });

  it("the instruction's ban is itself caught by the detector and its required form is not", () => {
    // The ban quotes the forbidden class, so the detector must see it there; the required form is
    // what the model is asked to write, so the detector must pass it.
    expect(referencesOptionByPosition(positionReferenceInstruction())).toBe(true);
    expect(matchingPositionReferencePatterns(POSITION_REFERENCE_REQUIRED_FORM)).toEqual([]);
  });

  it("the two generation guides warn about the same near-miss paraphrases the detector catches", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const root = path.resolve(here, "../..");
    for (const guide of [
      ".claude/skills/toefl-reading/references/generation-guide.md",
      ".claude/skills/toefl-listening/references/generation-guide.md",
    ]) {
      // The guides are hard-wrapped prose, so an example may break across a line.
      const text = fs.readFileSync(path.join(root, guide), "utf8").replace(/\s+/gu, " ");
      // Every entry: the guides' lists are hand-written copies of the exported array, and this keeps
      // them from drifting apart.
      const missing = POSITION_REFERENCE_FORBIDDEN_EXAMPLES.filter((example) => !text.includes(example));
      expect({ guide, missing }).toEqual({ guide, missing: [] });
      // ...and no gate-only number appears in a model-visible file: a model that learns a tolerance
      // drifts toward it.
      expect(text).not.toContain("0.01");
      expect(text).not.toContain("1.4");
    }
  });
});

describe("referencesOptionByPosition — the real published Sets", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const readingSet = JSON.parse(
    fs.readFileSync(path.join(root, "data/question-sets/reading/rd-6d02b750.json"), "utf8"),
  ) as Record<string, { dailyLife: { questions: { explanation: string }[] }[]; academic: { questions: { explanation: string }[] }[] }>;
  const listeningSet = JSON.parse(
    fs.readFileSync(path.join(root, "data/question-sets/listening/lsn-14659f38.json"), "utf8"),
  ) as Record<string, {
    listenChoose: { explanation: string }[];
    conversations: { questions: { explanation: string }[] }[];
    announcements: { questions: { explanation: string }[] }[];
    academicTalks: { questions: { explanation: string }[] }[];
  }>;
  const MODULES = ["router", "lowerModule", "upperModule"] as const;
  const listeningExplanations = MODULES.flatMap((m) => [
    ...listeningSet[m]!.listenChoose.map((i) => i.explanation),
    ...listeningSet[m]!.conversations.flatMap((s) => s.questions.map((q) => q.explanation)),
    ...listeningSet[m]!.announcements.flatMap((s) => s.questions.map((q) => q.explanation)),
    ...listeningSet[m]!.academicTalks.flatMap((s) => s.questions.map((q) => q.explanation)),
  ]);

  it("matches none of the 60 Explanations of lsn-14659f38, which cite a transcript and point at options by what they say", () => {
    expect(listeningExplanations).toHaveLength(60);
    expect(falsePositivesIn(listeningExplanations)).toEqual([]);
  });

  it("matches every one of those 60 once a position label is hung in front of it", () => {
    // The published text is the "description" half of what a model drafts; this is the draft the
    // prompt describes, with the label still in front of it.
    const labels = ["Option B is correct.", "The first one is correct.", "(C) is wrong.", "B and D are incorrect."];
    const labelled = listeningExplanations.map((explanation, i) => `${labels[i % labels.length]!} ${explanation}`);
    expect(labelled.filter((explanation) => !referencesOptionByPosition(explanation))).toEqual([]);
  });

  it("matches none of the 28 MCQ Explanations of rd-6d02b750 — no false positive on published prose", () => {
    const explanations = MODULES.flatMap((m) => [
      ...readingSet[m]!.dailyLife.flatMap((t) => t.questions.map((q) => q.explanation)),
      ...readingSet[m]!.academic.flatMap((p) => p.questions.map((q) => q.explanation)),
    ]);
    expect(explanations).toHaveLength(28);
    expect(falsePositivesIn(explanations)).toEqual([]);
  });
});

// The option-length cue (optionQuality.ts, part 2): whether a group's keys are the longest option
// more often than that group's own chance rate allows, and which Items to send for a fix.

function sample(id: string, label: string, lengths: number[], correctIndex: number): OptionBiasSample {
  return {
    label,
    id,
    options: lengths.map((len, i) => ({ id: `${id}-o${i}`, text: "x".repeat(len) })),
    correctOptionId: `${id}-o${correctIndex}`,
  };
}

const CAP = 1000; // "no cap" for the tests that are not about the cap

describe("optionLengthBiasFlags — each length measure is gated against its own exact chance rate", () => {
  it("neutralProbability is the item's own chance rate, not 1/n: ties suppress it", () => {
    const chars = OPTION_LENGTH_MEASURES.find((m) => m.name === "character length")!;
    const distinct = sample("q", "router/daily_life/x", [50, 40, 30, 20], 0);
    expect(neutralProbability(chars, distinct.options)).toBeCloseTo(0.25, 10);
    // Two options tied at the top: no option is strictly longest, so the predicate can never fire.
    const tied = sample("q", "router/daily_life/x", [50, 50, 30, 20], 0);
    expect(neutralProbability(chars, tied.options)).toBe(0);
    // A three-option Item's chance rate is 1/3, so 3- and 4-option Items cannot share one `1/n`.
    const three = sample("q", "router/conversation/x", [50, 40, 30], 0);
    expect(neutralProbability(chars, three.options)).toBeCloseTo(1 / 3, 10);
  });

  it("the word measure has its own, different chance rate on the same item", () => {
    const words = OPTION_LENGTH_MEASURES.find((m) => m.name === "word count")!;
    const options = [
      { id: "a", text: "one two three" },
      { id: "b", text: "aaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      { id: "c", text: "bb" },
      { id: "d", text: "cc" },
    ];
    // Only "a" is strictly longest by words; "b" is strictly longest by characters. One null shared
    // by the two measures would gate each against the wrong chance rate.
    expect(neutralProbability(words, options)).toBeCloseTo(0.25, 10);
    expect(isStrictlyLongestBy(words, options, "a")).toBe(true);
    expect(isStrictlyLongestBy(words, options, "b")).toBe(false);
    const chars = OPTION_LENGTH_MEASURES.find((m) => m.name === "character length")!;
    expect(isStrictlyLongestBy(chars, options, "b")).toBe(true);
  });

  it("flags a group biased on word count alone, with every option the same character length", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      label: "router/daily_life/x",
      id: `q${i}`,
      options: [
        { id: "o0", text: "one two three".padEnd(30, ".") },
        { id: "o1", text: "aaa".padEnd(30, ".") },
        { id: "o2", text: "bbb".padEnd(30, ".") },
        { id: "o3", text: "ccc".padEnd(30, ".") },
      ],
      correctOptionId: "o0",
    }));
    for (const item of items) expect(new Set(item.options.map((o) => o.text.length)).size).toBe(1);
    const flags = optionLengthBiasFlags(items, CAP);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((f) => f.detail.includes("word count"))).toBe(true);
  });

  it("tailAtLeast is the exact Poisson-binomial tail, so mixed option counts are handled natively", () => {
    expect(tailAtLeast([0.25, 0.25, 0.25, 0.25], 4)).toBeCloseTo(0.25 ** 4, 10);
    expect(tailAtLeast([0.25, 0.25, 0.25, 0.25], 0)).toBeCloseTo(1, 10);
    // 3-option and 4-option items in one group: mean is 1/3 + 1/4, not 2 * 1/n for any single n.
    expect(tailAtLeast([1 / 3, 0.25], 2)).toBeCloseTo((1 / 3) * 0.25, 10);
  });
});

describe("optionLengthBiasFlags — the ceiling fires on real cues and not on chance", () => {
  it("does not flag a chance-neutral group: 4 of 16 four-option keys longest is exactly the chance rate", () => {
    const items = [
      ...Array.from({ length: 4 }, (_, i) => sample(`hit${i}`, "router/daily_life/x", [50, 20, 20, 20], 0)),
      ...Array.from({ length: 12 }, (_, i) => sample(`miss${i}`, "router/daily_life/x", [20, 50, 20, 20], 0)),
    ];
    expect(optionLengthBiasFlags(items, CAP)).toEqual([]);
  });

  it("does not flag a single-item group, or three of four — small samples are not evidence", () => {
    expect(optionLengthBiasFlags([sample("q", "router/daily_life/x", [50, 20, 20, 20], 0)], CAP)).toEqual([]);
    const threeOfFour = [
      ...Array.from({ length: 3 }, (_, i) => sample(`hit${i}`, "router/daily_life/x", [50, 20, 20, 20], 0)),
      sample("miss", "router/daily_life/x", [20, 50, 20, 20], 0),
    ];
    expect(optionLengthBiasFlags(threeOfFour, CAP)).toEqual([]);
  });

  it("flags a group whose share is meaningfully above its own chance rate", () => {
    const items = [
      ...Array.from({ length: 12 }, (_, i) => sample(`hit${i}`, "router/daily_life/x", [50, 20, 20, 20], 0)),
      ...Array.from({ length: 8 }, (_, i) => sample(`miss${i}`, "router/daily_life/x", [20, 50, 20, 20], 0)),
    ];
    const flags = optionLengthBiasFlags(items, CAP);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((f) => f.id.startsWith("hit"))).toBe(true);
  });

  // With the key drawn uniformly among each Item's options, the Set carries no length information,
  // so every flag is a false positive. The bound is loose so the test is fast and cannot flake.
  it("fires on under a fifth of chance-neutral Sets", () => {
    const shapes: number[][] = [[52, 31, 24, 19], [40, 38, 22, 21], [33, 30, 28], [61, 25, 24, 12], [45, 44, 20]];
    let rngState = 20260811;
    const nextRandom = (): number => {
      rngState = (rngState * 1103515245 + 12345) % 2147483648;
      return rngState / 2147483648;
    };
    const TRIALS = 400;
    let fired = 0;
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const items: OptionBiasSample[] = [];
      for (const [taskType, count] of [["daily_life", 13], ["academic", 15]] as const) {
        for (let i = 0; i < count; i += 1) {
          const moduleName = ["router", "lowerModule", "upperModule"][i % 3]!;
          const lengths = shapes[i % shapes.length]!;
          const item = sample(`${taskType}-${i}`, `${moduleName}/${taskType}/x`, lengths, 0);
          const drawn = Math.floor(nextRandom() * item.options.length);
          items.push({ ...item, correctOptionId: item.options[drawn]!.id });
        }
      }
      if (optionLengthBiasFlags(items, 12).length > 0) fired += 1;
    }
    expect(fired / TRIALS).toBeLessThan(0.2);
  });
});

describe("optionLengthBiasFlags — option-count and module subpopulations", () => {
  // 12 three-option Items at 0% and 4 four-option Items at 100% in one legal `academic_talk`
  // bucket. Pooled that is 4/16 = 25.0% against a 43.8% pooled ceiling and passes, while a User
  // reaching those four wins every time by picking the longest. The Listening guide allows the
  // 3-/4-option mixture.
  it("catches a four-option concentration hiding inside a pooled bucket lifted by three-option items", () => {
    const items = [
      ...Array.from({ length: 12 }, (_, i) => sample(`three${i}`, "router/academic_talk/x", [20, 50, 20], 0)),
      ...Array.from({ length: 4 }, (_, i) => sample(`four${i}`, "router/academic_talk/x", [50, 20, 20, 20], 0)),
    ];
    const flags = optionLengthBiasFlags(items, CAP);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((f) => f.id.startsWith("four"))).toBe(true);
    expect(flags.every((f) => f.detail.includes("4-option"))).toBe(true);
    // ...and the pooled Task Type group passes on its own, or this test would prove nothing.
    expect(flags.some((f) => f.detail.includes(`within "academic_talk"`))).toBe(false);
  });

  it("catches a concentration confined to one module while the pooled task type passes", () => {
    const items = [
      ...Array.from({ length: 10 }, (_, i) => sample(`r${i}`, "router/academic/x", [20, 50, 20, 20], 0)),
      ...Array.from({ length: 15 }, (_, i) => sample(`lo${i}`, "lowerModule/academic/x", [20, 50, 20, 20], 0)),
      ...Array.from({ length: 5 }, (_, i) => sample(`up${i}`, "upperModule/academic/x", [50, 20, 20, 20], 0)),
    ];
    const flags = optionLengthBiasFlags(items, CAP);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((f) => f.id.startsWith("up"))).toBe(true);
    // The `module`, `module+task-type` and fine groups have identical membership on this fixture,
    // so de-duplication names the coarsest. What matters is that a module-grain group caught it,
    // not which of the three is named.
    expect(flags.every((f) => /within "upperModule(?:\/academic(?:\/4-option)?)?"/.test(f.detail))).toBe(true);
    expect(flags.some((f) => f.detail.includes(`within "academic"`))).toBe(false);
  });

  it("de-duplicates groups with identical membership, so an option-count-uniform Set is not tested twice", () => {
    const items = Array.from({ length: 20 }, (_, i) => sample(`q${i}`, "router/daily_life/x", [50, 20, 20, 20], 0));
    const flags = optionLengthBiasFlags(items, CAP);
    // One group, one measure: the excess is counted once, not once per level.
    expect(new Set(flags.map((f) => f.id)).size).toBe(flags.length);
    expect(flags.every((f) => f.detail.includes(`within "daily_life"`))).toBe(true);
  });
});

describe("optionLengthBiasFlags — taker paths and the whole Set", () => {
  function biasedItem(id: string, label: string, hit: boolean): OptionBiasSample {
    return {
      label,
      id,
      options: [50, 20, 20, 20].map((len, i) => ({ id: `${id}-o${i}`, text: "x".repeat(len) })),
      correctOptionId: hit ? `${id}-o0` : `${id}-o1`,
    };
  }
  /** `[module, taskType, count, howManyOfThemAreStrictlyLongest]` */
  function build(spec: [string, string, number, number][]): OptionBiasSample[] {
    const out: OptionBiasSample[] = [];
    for (const [moduleName, taskType, count, hits] of spec) {
      for (let i = 0; i < count; i += 1) out.push(biasedItem(`${moduleName}-${taskType}-${i}`, `${moduleName}/${taskType}/x`, i < hits));
    }
    return out;
  }
  const groupsOf = (flags: { detail: string }[]) => new Set(flags.map((f) => /within "([^"]+)"/.exec(f.detail)![1]!));

  // `moduleRouter.ts`'s `decidePath` sends every Attempt to the Router Module plus exactly one of
  // Lower and Upper, so `router+lowerModule` and `router+upperModule` are the only populations a
  // Simulation sits. Here the bias is spread across two Task Types inside one such path, thinly
  // enough that no Task Type group, no fine group and not the whole Set can reject it (5 of 10 in a
  // 4-option group is a 1-in-13 event, not evidence), while the path sits at 20 of 40 = 50% against
  // a 25% chance rate. This level keeps bias from being parked in one arm of the routing tree.
  it("catches a concentration spread across one taker path while every other group passes", () => {
    const flags = optionLengthBiasFlags(
      build([
        ["router", "daily_life", 10, 5], ["router", "academic", 10, 5],
        ["lowerModule", "daily_life", 10, 5], ["lowerModule", "academic", 10, 5],
        ["upperModule", "daily_life", 20, 0], ["upperModule", "academic", 20, 0],
      ]),
      CAP,
    );
    expect(flags.length).toBeGreaterThan(0);
    expect(groupsOf(flags)).toEqual(new Set(["router+lowerModule"]));
    // The clean path is untouched: no upperModule Item is remediated for someone else's bias.
    expect(flags.filter((f) => f.id.startsWith("upperModule"))).toEqual([]);
  });

  it("catches a Set-wide concentration that every path, task type and fine group individually tolerates", () => {
    const flags = optionLengthBiasFlags(
      build([
        ["lowerModule", "daily_life", 10, 5], ["lowerModule", "academic", 10, 5],
        ["upperModule", "daily_life", 10, 5], ["upperModule", "academic", 10, 5],
      ]),
      CAP,
    );
    expect(flags.length).toBeGreaterThan(0);
    expect(groupsOf(flags)).toEqual(new Set(["the whole Set"]));
  });

  it("still flags only the excess at a coarse level, so a Set-wide finding is not a Set-wide regeneration", () => {
    const flags = optionLengthBiasFlags(
      build([
        ["lowerModule", "daily_life", 10, 5], ["lowerModule", "academic", 10, 5],
        ["upperModule", "daily_life", 10, 5], ["upperModule", "academic", 10, 5],
      ]),
      CAP,
    );
    // 40 items, chance count 10, ceiling 14 -> 20 - 14 = 6 fixes, not all 20 flagged items.
    expect(flags).toHaveLength(6);
  });
});

describe("optionLengthBiasFlags — the Router Module and the single-Task-Type Drill population", () => {
  function biasedItem(id: string, label: string, hit: boolean): OptionBiasSample {
    return {
      label,
      id,
      options: [50, 20, 20, 20].map((len, i) => ({ id: `${id}-o${i}`, text: "x".repeat(len) })),
      correctOptionId: hit ? `${id}-o0` : `${id}-o1`,
    };
  }
  function build(spec: [string, string, number, number][]): OptionBiasSample[] {
    const out: OptionBiasSample[] = [];
    for (const [moduleName, taskType, count, hits] of spec) {
      for (let i = 0; i < count; i += 1) out.push(biasedItem(`${moduleName}-${taskType}-${i}`, `${moduleName}/${taskType}/x`, i < hits));
    }
    return out;
  }
  const groupsOf = (flags: { detail: string }[]) => new Set(flags.map((f) => /within "([^"]+)"/.exec(f.detail)![1]!));

  // Drills never route: both Drill pages call `stimuliForKinds(set.router, kinds)`, so the Router
  // Module is the whole scored population of every Drill, and a full Drill sits all of it. Without a
  // Router-only group, a bias of 9/12 = 75.0% (Reading) or 18/26 = 69.2% (Listening) confined to
  // the Router passes with no flag. Here the bias is spread across two router Task Types thinly
  // enough that no Task Type, fine, path or Set-wide group can reject it.
  it("catches a concentration confined to the Router Module, which every Drill sits end to end", () => {
    const flags = optionLengthBiasFlags(
      build([
        ["router", "daily_life", 8, 5], ["router", "academic", 8, 5],
        ["lowerModule", "daily_life", 12, 0], ["lowerModule", "academic", 12, 0],
        ["upperModule", "daily_life", 12, 0], ["upperModule", "academic", 12, 0],
      ]),
      CAP,
    );
    expect(flags.length).toBeGreaterThan(0);
    expect(groupsOf(flags)).toEqual(new Set(["router"]));
    expect(flags.every((f) => f.id.startsWith("router"))).toBe(true);
  });

  // The single-Task-Type Drill population, `router ∩ taskType` as a whole. The schema allows 3 or 4
  // options per Listening question and the guide asks for "3-4 options per question", so a Set that
  // mixes counts inside one router Task Type splits that Drill into two fine cells, and only this
  // group gates it whole. This fixture is that Set.
  it("catches a drill population that a mixed-option-count Set splits across two fine cells", () => {
    const threeOption = (id: string, hit: boolean): OptionBiasSample => ({
      label: "router/conversation/x",
      id,
      options: [50, 20, 20].map((len, i) => ({ id: `${id}-o${i}`, text: "x".repeat(len) })),
      correctOptionId: hit ? `${id}-o0` : `${id}-o1`,
    });
    const items: OptionBiasSample[] = [
      ...Array.from({ length: 8 }, (_, i) => threeOption(`c3-${i}`, i < 6)),
      ...Array.from({ length: 8 }, (_, i) => biasedItem(`c4-${i}`, "router/conversation/x", i < 5)),
      // Clean padding, so `router`, `conversation` and the taker paths are all populations other
      // than `router/conversation`, and all pass: otherwise de-duplication would hand the finding
      // to a coarser group and this test would prove nothing.
      ...Array.from({ length: 20 }, (_, i) => biasedItem(`rt-${i}`, "router/academic_talk/x", false)),
      ...Array.from({ length: 24 }, (_, i) => biasedItem(`lo-${i}`, "lowerModule/conversation/x", false)),
      ...Array.from({ length: 20 }, (_, i) => biasedItem(`up-${i}`, "upperModule/academic_talk/x", false)),
    ];
    const flags = optionLengthBiasFlags(items, CAP);
    expect(flags.length).toBeGreaterThan(0);
    // Neither fine cell can reject its own half (6/8 three-option and 5/8 four-option both sit inside
    // their own tolerances); the drill population as a whole is what fails.
    expect(groupsOf(flags)).toEqual(new Set(["router/conversation"]));
  });
});

describe("optionLengthBiasFlags — the excess is drawn across modules rather than concentrated", () => {
  function item(id: string, moduleName: string, hit: boolean): OptionBiasSample {
    return {
      label: `${moduleName}/daily_life/x`,
      id,
      options: [50, 20, 20, 20].map((len, i) => ({ id: `${id}-o${i}`, text: "x".repeat(len) })),
      correctOptionId: hit ? `${id}-o0` : `${id}-o1`,
    };
  }

  it("draws a group's excess across every module rather than in traversal order", () => {
    // Sized so exactly one group flags, the whole Set (15 of 30, chance 7.5, ceiling 10.5), while
    // every module group (5 of 10, ceiling 6) and both taker paths (10 of 20, ceiling 10) pass. That
    // isolates the order within the group: the excess is 5 and traversal starts at the router, so
    // taking the first five hits would draw only router Items and leave the bias concentrated in
    // the modules traversed last.
    const items = [
      ...Array.from({ length: 10 }, (_, i) => item(`router-${i}`, "router", i < 5)),
      ...Array.from({ length: 10 }, (_, i) => item(`lower-${i}`, "lowerModule", i < 5)),
      ...Array.from({ length: 10 }, (_, i) => item(`upper-${i}`, "upperModule", i < 5)),
    ];
    const flags = optionLengthBiasFlags(items, CAP);
    expect(flags).toHaveLength(5);
    // One task type only, so the task-type group and the Set-wide group have identical membership
    // and de-duplicate to the first-listed name.
    expect(new Set(flags.map((f) => /within "([^"]+)"/.exec(f.detail)![1]!))).toEqual(new Set(["daily_life"]));
    const drawnFrom = (prefix: string) => flags.filter((f) => f.id.startsWith(prefix)).length;
    expect(drawnFrom("router")).toBeGreaterThan(0);
    expect(drawnFrom("lower")).toBeGreaterThan(0);
    expect(drawnFrom("upper")).toBeGreaterThan(0);
  });

  it("draws from the module that is furthest above its own chance rate first", () => {
    // upperModule is the worst offender by share (8 of 10) and is not starved by a module that is
    // merely traversed earlier.
    const items = [
      ...Array.from({ length: 10 }, (_, i) => item(`router-${i}`, "router", i < 3)),
      ...Array.from({ length: 10 }, (_, i) => item(`lower-${i}`, "lowerModule", i < 4)),
      ...Array.from({ length: 10 }, (_, i) => item(`upper-${i}`, "upperModule", i < 8)),
    ];
    const flags = optionLengthBiasFlags(items, 3);
    expect(flags).toHaveLength(3);
    expect(flags.filter((f) => f.id.startsWith("upper")).length).toBeGreaterThanOrEqual(1);
    expect(flags[0]!.id.startsWith("upper")).toBe(true);
  });
});

describe("optionLengthBiasFlags — excess-only, capped and deferring", () => {
  it("flags only the excess needed to bring the group back under its own ceiling", () => {
    const items = Array.from({ length: 20 }, (_, i) => sample(`q${i}`, "router/daily_life/x", [50, 20, 20, 20], 0));
    // 20 Items, chance count 20 * 0.25 = 5, ceiling 5 * 1.4 = 7 -> 20 - 7 = 13 fixes, not 20.
    expect(optionLengthBiasFlags(items, CAP)).toHaveLength(13);
  });

  it("caps the per-round draw and defers the rest — the selection is recomputed, never marked", () => {
    const items = Array.from({ length: 40 }, (_, i) => sample(`q${i}`, "router/daily_life/x", [50, 20, 20, 20], 0));
    const round1 = optionLengthBiasFlags(items, 12);
    expect(round1).toHaveLength(12);
    // "Fix" round 1's Items by moving the key off the longest option, then re-run: the same
    // function, with no memory of round 1, picks a different batch rather than re-flagging the fixed
    // ones or returning nothing.
    const fixed = new Set(round1.map((f) => f.id));
    const afterRound1 = items.map((item) =>
      fixed.has(item.id) ? { ...item, correctOptionId: item.options[1]!.id } : item,
    );
    const round2 = optionLengthBiasFlags(afterRound1, 12);
    expect(round2.length).toBeGreaterThan(0);
    expect(round2.filter((f) => fixed.has(f.id))).toEqual([]);
  });

  it("draws round-robin across offending groups so one group cannot starve another", () => {
    const items = [
      ...Array.from({ length: 20 }, (_, i) => sample(`dl${i}`, "router/daily_life/x", [50, 20, 20, 20], 0)),
      ...Array.from({ length: 20 }, (_, i) => sample(`ap${i}`, "router/academic/x", [50, 20, 20, 20], 0)),
    ];
    const flags = optionLengthBiasFlags(items, 12);
    expect(flags).toHaveLength(12);
    expect(flags.filter((f) => f.id.startsWith("dl")).length).toBeGreaterThan(0);
    expect(flags.filter((f) => f.id.startsWith("ap")).length).toBeGreaterThan(0);
  });

  it("returns an empty selection rather than a violation when nothing is over its ceiling", () => {
    expect(optionLengthBiasFlags([], CAP)).toEqual([]);
    const neutral = Array.from({ length: 20 }, (_, i) =>
      sample(`q${i}`, "router/daily_life/x", [20, 50, 20, 20], i % 4),
    );
    expect(optionLengthBiasFlags(neutral, CAP)).toEqual([]);
  });

  it("never puts item text in `detail` — it reaches job.error and the Dashboard", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      label: "router/daily_life/x",
      id: `q${i}`,
      options: [
        { id: "o0", text: "the community centre closes for renovation on Friday afternoon" },
        { id: "o1", text: "short" },
        { id: "o2", text: "brief" },
        { id: "o3", text: "small" },
      ],
      correctOptionId: "o0",
    }));
    const flags = optionLengthBiasFlags(items, CAP);
    expect(flags.length).toBeGreaterThan(0);
    for (const flag of flags) {
      expect(flag.detail).not.toContain("community centre");
      expect(flag.detail).not.toContain("renovation");
    }
  });
});

describe("wordCount", () => {
  it("counts word tokens, not whitespace-separated tokens", () => {
    expect(wordCount("a b — c")).toBe(3);
    expect(wordCount("  well-known don't  ")).toBe(2);
    expect(wordCount("— —")).toBe(0);
    expect(wordCount("")).toBe(0);
  });
});
