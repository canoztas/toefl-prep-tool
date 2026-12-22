import { describe, expect, it } from "vitest";
import {
  matchingPositionReferencePatterns,
  referencesOptionByPosition,
} from "../src/services/optionQuality.js";

// "first", "last", "top", "above" and "end" are position words only when they place an option in the
// list. Inside a description of what an option says ("the option about arriving first"), inside a
// longer word ("the laptop option"), or as an adverb about the Stimulus ("try the online option
// first"), they are the form the Explanation rules require. An Explanation in that form cannot be
// rewritten away from the detector, so a false positive here re-flags every round until the verify
// budget is gone.

const CONTENT_DESCRIPTIONS = [
  "The option about arriving first is the correct answer.",
  "The option that mentions the last bus contradicts the schedule.",
  "The option about the top floor is wrong.",
  "The one that says the final exam moved to Friday is correct.",
  "The option saying the first meeting was cancelled is not supported.",
  "The option that puts safety above speed is the correct answer.",
  "The option about turning in the form before lunch is correct.",
  "The option saying the old method was better contradicts the recording.",
  "The answer about leaving earlier does not match the time the speaker gives.",
  // The position word is only part of a longer word.
  "The laptop option is wrong, because the notice only lists tablets.",
  "The desktop choice is correct.",
  "The breakfast option is the correct answer.",
  // The position word is an adverb about the Stimulus, not a place in the list.
  "The advisor suggests trying the online option first, which is the correct answer.",
  "The student made that choice last semester, so the answer about switching majors is wrong.",
  "He must make his choice at the end of the week, which is why the Friday answer is correct.",
  "She states her choice at the start of the term, so the answer about waiting is wrong.",
];

const SLOT_REFERENCES = [
  "The first two options have nothing to do with the passage.",
  "The latter option is the correct answer.",
  "The last option is the right one.",
  "The options above are wrong.",
  "The choice listed above is the right one.",
  "The preceding option mentions the parking lot and is wrong.",
  "The top choice is wrong.",
  "The option listed first is the correct answer.",
  "The choice that comes last is wrong.",
  "The option at the top is wrong.",
  "The choice at the end is the correct answer.",
  "The choice at the end of the list is the correct answer.",
];

describe("position-reference detector — a position word that describes content", () => {
  it.each(CONTENT_DESCRIPTIONS)("does not fire on %s", (phrase) => {
    expect(matchingPositionReferencePatterns(phrase)).toEqual([]);
  });

  it.each(SLOT_REFERENCES)("still fires on the slot reference %s", (phrase) => {
    expect(referencesOptionByPosition(phrase)).toBe(true);
  });
});
