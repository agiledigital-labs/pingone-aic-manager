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

/**
 * A second, independent instance of the module, read with fresh transform lists on every call so
 * each call starts from an empty memo: the uncached reading the differential tests compare against.
 * Its own memo list resets every 16 calls, which never touches `grammar`'s.
 */
const uncachedModule = (() => {
  const load = createRequire(import.meta.url);
  const resolved = load.resolve(bindingsCrestFilterPath);
  const saved = load.cache[resolved];
  delete load.cache[resolved];
  try { return load(bindingsCrestFilterPath) as typeof grammar; }
  finally { load.cache[resolved] = saved; }
})();
const uncached = (candidate: string, op: string, expected: string, cases: Transform[], spaces: Transform[]): Read =>
  uncachedModule.readStrings(candidate, op, expected, [...cases], [...spaces]);

/** A seeded PRNG (mulberry32), so a failure names a reproducible case. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const OPS = ["eq", "co", "sw", "gt", "ge", "lt", "le"];
// Edge pieces: case (Kelvin sign, dotted I, sharp s), space (NBSP, ideographic, tab), the Unicode
// readings (soft hyphen, zero-width space, ligature, combining acute, full-width), and names a
// plain-object memo would misread (`__proto__`, `constructor`, `toString`, `s`, `s__proto__`).
const PIECES = ["a", "A", "user", "User", " ", "  ", "\u00a0", "\u3000", "\t", "\u00ad", "\u200b", "\ufb01", "fi", "e\u0301",
  "\u00e9", "\u212a", "K", "k", "\u0130", "i", "\u1e9e", "ss", "\uff21", "__proto__", "constructor", "toString", "s",
  "s__proto__", "hasOwnProperty", ""];
const word = (rand: () => number): string =>
  Array.from({ length: 1 + Math.floor(rand() * 3) }, () => PIECES[Math.floor(rand() * PIECES.length)]).join("");
const RULES: [Transform[], Transform[]][] = [
  [[t.identity!], [t.identity!]],
  [[t.identity!, t.asciiLower!, t.charLower!], [t.identity!, t.trim!]],
  [[t.identity!, t.asciiLower!, t.fullLower!, t.asciiUpper!, t.foldLower!, t.charLower!, t.fullFold!],
    [t.identity!, t.trim!, t.collapse!, t.wideTrim!, t.wideCollapse!]],
];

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

describe("readStrings answers as an uncached reading does", () => {
  it("over generated strings with Unicode edges and special names, every op and three rule sets", () => {
    const rand = prng(20261130);
    // A small pool, so most calls hit the memo built by earlier ones.
    const pool = Array.from({ length: 120 }, () => word(rand)).concat(PIECES);
    let differences = 0;
    for (let i = 0; i < 6000; i += 1) {
      const [cases, spaces] = RULES[i % RULES.length]!;
      const candidate = pool[Math.floor(rand() * pool.length)]!;
      const expected = pool[Math.floor(rand() * pool.length)]!;
      const op = OPS[Math.floor(rand() * OPS.length)]!;
      const memoised = grammar.readStrings(candidate, op, expected, cases, spaces);
      const fresh = uncached(candidate, op, expected, cases, spaces);
      if (JSON.stringify(memoised) !== JSON.stringify(fresh)) {
        differences += 1;
        expect({ candidate, op, expected, memoised }).toEqual({ candidate, op, expected, memoised: fresh });
      }
    }
    expect(differences).toBe(0);
  });

  it("and still does after the memo empties at its cap", () => {
    const rand = prng(7);
    const cases = counting(t.identity!, t.asciiLower!);
    const spaces = counting(t.identity!, t.trim!);
    const pool = Array.from({ length: 200 }, () => word(rand)).concat(PIECES);
    const before = pool.map((s, i) => grammar.readStrings(s, OPS[i % OPS.length]!, "user", cases.fs, spaces.fs));
    // A pool string is read once and then memoised: reading it again costs nothing.
    const warm = cases.calls() + spaces.calls();
    grammar.readStrings(pool[0]!, "eq", "user", cases.fs, spaces.fs);
    expect(cases.calls() + spaces.calls()).toBe(warm);
    // More distinct strings than the cap (32,768) empty the memo at least once.
    for (let i = 0; i < 33_000; i += 1) grammar.readStrings(`filler${i}`, "eq", "user", cases.fs, spaces.fs);
    const filled = cases.calls() + spaces.calls();
    // Discriminating: the reset happened, because a memoised pool string is read afresh.
    grammar.readStrings(pool[0]!, "eq", "user", cases.fs, spaces.fs);
    expect(cases.calls() + spaces.calls()).toBeGreaterThan(filled);
    const after = pool.map((s, i) => grammar.readStrings(s, OPS[i % OPS.length]!, "user", cases.fs, spaces.fs));
    expect(after).toEqual(before);
    expect(after).toEqual(pool.map((s, i) => uncached(s, OPS[i % OPS.length]!, "user", [t.identity!, t.asciiLower!], [t.identity!, t.trim!])));
  });

  it.each([
    // Hand-checked answers for the Unicode edges, independent of either instance's memo.
    ["soft hyphen", "x\u00ady", "eq", "xy", { answer: false, dimension: "unicode" }],
    ["ligature", "\ufb01le", "eq", "file", { answer: false, dimension: "unicode" }],
    // Java's per-char lower case maps the Kelvin sign to `k`, as ASCII lower case maps `K`, so the
    // case reading (tried before the Unicode ones) disagrees first.
    ["Kelvin sign", "\u212a", "eq", "K", { answer: false, dimension: "case" }],
    ["combining acute", "e\u0301", "eq", "\u00e9", { answer: false, dimension: "unicode" }],
    ["NBSP", "a\u00a0b", "eq", "a b", { answer: false, dimension: "unicode" }],
    ["case", "User", "eq", "user", { answer: false, dimension: "case" }],
    ["edge space", " user", "sw", "user", { answer: false, dimension: "space" }],
    ["__proto__", "__proto__", "eq", "__proto__", { answer: true, dimension: null }],
    ["__proto__ against s", "s", "eq", "__proto__", { answer: false, dimension: null }],
  ])("%s", (_name, candidate, op, expected, read) => {
    const [cases, spaces] = RULES[1]!;
    expect(grammar.readStrings(candidate, op, expected, cases, spaces)).toEqual(read);
    expect(grammar.readStrings(candidate, op, expected, cases, spaces)).toEqual(read);
    expect(uncached(candidate, op, expected, cases, spaces)).toEqual(read);
  });
});
