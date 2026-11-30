/**
 * `readStrings` memoises every reading of a string. A query compares each stored value against the
 * literal, record after record and query after query, and before the memo every comparison ran
 * every case, space and Unicode reading of both strings again: on a demo journeys file whose IDM
 * held 10,000 seeded users, identity lookups made the driver run 1.1 journeys a real second
 * instead of ~57. These tests pin the memo by counting the readings, not by timing.
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { bindingsCrestFilterPath } from "../../src/paths.ts";

type Transform = (text: string) => string;
type Read = { answer: boolean; dimension: string | null };
const grammar = createRequire(import.meta.url)(bindingsCrestFilterPath) as {
  readStrings(candidate: string, op: string, expected: string, cases: Transform[], spaces: Transform[]): Read;
  transforms: Record<string, Transform>;
};
const t = grammar.transforms;

/** `transforms` that count their calls. */
function counting(...fs: Transform[]): { fs: Transform[]; calls: () => number } {
  let n = 0;
  return { fs: fs.map((f) => (text: string) => ((n += 1), f(text))), calls: () => n };
}

describe("readStrings memoises the readings of each string", () => {
  it("reads a stored value once, however many queries compare it", () => {
    const cases = counting(t.identity!, t.asciiLower!, t.charLower!);
    const spaces = counting(t.identity!, t.trim!);
    const stored = Array.from({ length: 500 }, (_, i) => `user${String(i).padStart(4, "0")}`);
    const first = stored.map((s) => grammar.readStrings(s, "eq", "user0042", cases.fs, spaces.fs));
    const afterFirst = cases.calls() + spaces.calls();
    expect(afterFirst).toBeGreaterThan(0);
    // Discriminating: without the memo the second pass reads every string again (as many calls again).
    const second = stored.map((s) => grammar.readStrings(s, "eq", "user0042", cases.fs, spaces.fs));
    expect(cases.calls() + spaces.calls()).toBe(afterFirst);
    expect(second).toEqual(first);
    expect(first.filter((r) => r.answer)).toHaveLength(1);
  });

  it("keeps one memo per (cases, spaces) pair: the same text under another rule is read afresh", () => {
    const exact = [t.identity!];
    const folded = [t.asciiLower!];
    const space = [t.identity!];
    // Discriminating: a memo keyed by the text alone would answer the folded read with the exact one.
    expect(grammar.readStrings("User0001", "eq", "user0001", exact, space)).toEqual({ answer: false, dimension: null });
    expect(grammar.readStrings("User0001", "eq", "user0001", folded, space)).toEqual({ answer: true, dimension: null });
    expect(grammar.readStrings("User0001", "eq", "user0001", exact, space)).toEqual({ answer: false, dimension: null });
  });

  it.each([
    ["case", "User0001", "user0001"],
    ["space", "user0001 ", "user0001"],
    ["unicode", "x­y", "xy"],
    [null, "user0001", "user0002"],
  ])("names the %s dimension the same on a first and a memoised read", (dimension, candidate, expected) => {
    const cases = [t.identity!, t.asciiLower!];
    const spaces = [t.identity!, t.trim!];
    const first = grammar.readStrings(candidate, "eq", expected, cases, spaces);
    expect(first).toEqual({ answer: false, dimension });
    expect(grammar.readStrings(candidate, "eq", expected, cases, spaces)).toEqual(first);
  });
});
