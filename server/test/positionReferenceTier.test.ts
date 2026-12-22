import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyGenerationCheck } from "../src/services/generationCheckPolicy.js";
import { readingContentViolations, verifyReadingSet } from "../src/services/readingGenerator.js";
import { listeningContentViolations, verifyListeningSet } from "../src/services/listeningGenerator.js";
import type { SkillTaskRunner } from "../src/services/generationReasoning.js";
import type { SkillTaskRequest } from "../src/services/reasoning/router.js";
import { allOkReadingVerdict, assembledReadingSet, fence, routed } from "./helpers/readingVerifyFixture.js";
import { allOkListeningVerdict, listeningSetForVerify } from "./helpers/listeningGenerationFixture.js";

// An explanation that names an option by its slot ("Option A is correct") is wrong as soon as the
// options are shuffled, and the shuffle is the last thing that happens to a Set. The rewrite gets
// every repair round the loop has. If it never lands, the Set still publishes: the Item is
// answerable and keyed correctly. Its options are left in the order the explanation describes, so
// the explanation stays true, and the Set carries a note saying so.

const POSITIONAL = "Option A is correct; the other options contradict the passage.";
/** The same Explanation in the required form: it points at options only by what they say. */
const BY_CONTENT = "The reply that agrees to help is correct; the other options contradict the passage.";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("explanation-position-reference tier", () => {
  it.each(["reading", "listening"] as const)("is repair-then-accept with an advisory ending in %s", (section) => {
    expect(classifyGenerationCheck({ family: "content-gate", section, kind: "explanation-position-reference" }))
      .toEqual({ tier: "repair-then-accept", unrepaired: "advisory" });
  });
});

describe("the content gate on an English Explanation that names a slot", () => {
  it("flags it in a Reading Set as a position reference, and not as a language or length problem", async () => {
    const set = await assembledReadingSet();
    const [named, described] = set.router.dailyLife[0]!.questions;
    named!.explanation = POSITIONAL;
    described!.explanation = BY_CONTENT;
    const violations = readingContentViolations(set);
    expect(violations.filter((v) => v.id === named!.id).map((v) => v.kind)).toEqual(["explanation-position-reference"]);
    expect(violations.filter((v) => v.id === described!.id)).toEqual([]);
  });

  it("flags it in a Listening Set the same way", () => {
    const set = listeningSetForVerify();
    const [named, described] = set.router.listenChoose;
    named!.explanation = POSITIONAL;
    described!.explanation = BY_CONTENT;
    const violations = listeningContentViolations(set);
    expect(violations.filter((v) => v.id === named!.id).map((v) => v.kind)).toEqual(["explanation-position-reference"]);
    expect(violations.filter((v) => v.id === described!.id)).toEqual([]);
  });
});

describe("an explanation whose position reference never gets repaired", () => {
  it("publishes a Reading Set with the Item's options in the order its explanation names, and a note", async () => {
    // Every shuffle draws j = 0, which moves every option: an unexempted Item cannot keep its order.
    vi.spyOn(Math, "random").mockReturnValue(0);
    const set = await assembledReadingSet();
    const question = set.router.dailyLife[0]!.questions[0]!;
    question.explanation = POSITIONAL;
    const run = (async (request: SkillTaskRequest<unknown>) => {
      if (request.task.task === "verify") return routed(request, allOkReadingVerdict(request.prompt));
      const payload = fence(request.prompt, "mcq-position-reference-rewrite") as { flagged: { id: string }[] };
      return routed(request, { explanations: payload.flagged.map(({ id }) => ({ id, explanation: POSITIONAL })) });
    }) as SkillTaskRunner;

    const published = await verifyReadingSet(set, run, undefined, set.id);
    const kept = published.router.dailyLife[0]!.questions[0]!;
    expect(kept.explanation).toBe(POSITIONAL);
    expect(kept.options).toEqual(question.options);
    expect(kept.correctOptionId).toBe(question.correctOptionId);
    const sibling = published.router.dailyLife[0]!.questions[1]!;
    expect(sibling.options).not.toEqual(set.router.dailyLife[0]!.questions[1]!.options);
    expect(published.advisoryNotes).toContainEqual(
      expect.objectContaining({ check: "content-gate", detail: "explanation-position-reference", taskType: "daily_life" }),
    );
  });

  it("publishes a Listening Set the same way", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const set = listeningSetForVerify();
    const item = set.router.listenChoose[0]!;
    item.explanation = POSITIONAL;
    const run = (async (request: SkillTaskRequest<unknown>) => {
      if (request.task.task === "verify") return routed(request, allOkListeningVerdict(request.prompt));
      const payload = fence(request.prompt, "explanation-rewrite") as { flagged: { id: string }[] };
      // The rewrite fails only for the Item under test; any other Item sent here comes back clean.
      return routed(request, {
        explanations: payload.flagged.map(({ id }) => ({ id, explanation: id === item.id ? POSITIONAL : BY_CONTENT })),
      });
    }) as SkillTaskRunner;

    const published = await verifyListeningSet(set, run, undefined, set.id);
    const kept = published.router.listenChoose[0]!;
    expect(kept.explanation).toBe(POSITIONAL);
    expect(kept.options).toEqual(item.options);
    expect(kept.correctOptionId).toBe(item.correctOptionId);
    expect(published.router.listenChoose[1]!.options).not.toEqual(set.router.listenChoose[1]!.options);
    expect(published.advisoryNotes).toContainEqual(
      expect.objectContaining({ check: "content-gate", detail: "explanation-position-reference" }),
    );
  });
});
