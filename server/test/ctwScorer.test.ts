import { describe, expect, it } from "vitest";
import { scoreCtwGap } from "../src/services/ctwScorer.js";

// A Complete the Words gap is scored by exact match on the letters typed: NFKC normalisation and
// surrounding whitespace are forgiven, case is not.
describe("scoreCtwGap", () => {
  it("matches exactly after NFKC + trim", () => {
    expect(scoreCtwGap("ght", " ght ")).toBe(true);
    expect(scoreCtwGap("ght", "ght")).toBe(true);
    expect(scoreCtwGap("ght", "\uff47\uff48\uff54")).toBe(true); // full-width "ght", written as escapes; it normalizes via NFKC
  });
  it("is case-sensitive — no mercy, the ETS rule", () => {
    expect(scoreCtwGap("ght", "Ght")).toBe(false);
  });
  it("rejects near-misses and empties", () => {
    expect(scoreCtwGap("ght", "gth")).toBe(false);
    expect(scoreCtwGap("ght", "")).toBe(false);
  });
});
