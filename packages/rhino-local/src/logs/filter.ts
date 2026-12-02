/**
 * The `_queryFilter` the emulated `GET /monitoring/logs` evaluates: what docs/api/08-logs.md
 * ("Filtering logs on the server", verified 2026-12-02) records the tenant honouring, and nothing
 * wider.
 *
 * Recorded, and evaluated here: `eq`, `sw`, `co`, `pr`, `and`, `or`, `!( … )`, `true` and `false`
 * on `/payload/…` paths, nested ones included; matching is case-insensitive; a plain-text payload
 * or a missing field matches no payload-field filter; on a JSON null `pr` is true, `sw` false, and
 * `eq` and `co` an unknown that drops the record even under `!( … )`; the filter applies before
 * paging. Recorded failing, and answered
 * with the tenant's 500: a `payload/…` path without the leading slash, and `/source`, `/type` and
 * `/timestamp`. Everything else is the emulator's own 501.
 *
 * The grammar is the shared CREST one (crest-filter.cjs `parse`). Its `prepare` and `evaluate` are
 * not used: they carry DS measurements (an escaped quote never matching, quoted integers, per-field
 * matching rules) that say nothing about the log store.
 */
import { createRequire } from "node:module";
import { bindingsCrestFilterPath } from "../paths.ts";
import type { LogRecord } from "./record.ts";

type Ast =
  | { readonly kind: "true" | "false" }
  | { readonly kind: "and" | "or"; readonly left: Ast; readonly right: Ast }
  | { readonly kind: "not"; readonly inner: Ast }
  | { readonly kind: "pr"; readonly field: string }
  | { readonly kind: "cmp"; readonly field: string; readonly op: string; readonly value: unknown };

const grammar = createRequire(import.meta.url)(bindingsCrestFilterPath) as {
  parse(input: unknown): { ast: Ast; error?: undefined } | { error: "parse" | "unsupported"; reason: string };
  transforms: Record<"fullLower" | "foldLower" | "fullFold" | "charLower", (text: string) => string>;
};

/** A filter this emulator evaluates. */
export type LogFilter = { readonly ast: Ast };

/**
 * How the server answers a filter before reading any record: evaluated, the tenant's measured 500,
 * or the emulator's 501 for what nobody measured. An unmeasured part wins over a measured 500, so
 * an unmodelled combination is never answered as the 500.
 */
export type Classified =
  | { readonly filter: LogFilter }
  | { readonly status: 500 | 501; readonly reason: string };

/** Top-level fields doc 08 measured answering 500. */
const UNFILTERABLE: ReadonlySet<string> = new Set(["/source", "/type", "/timestamp"]);
const COMPARISONS: ReadonlySet<string> = new Set(["eq", "sw", "co"]);

/**
 * Whether a string literal in `text`, which the grammar parsed, holds a `\` escape. A `"` always
 * opens a literal (the grammar reads it as a delimiter), and a literal without a `\` holds no `"`,
 * so toggling on `"` tracks the literals until the first escape.
 */
function escapeInLiteral(text: string): boolean {
  let inLiteral = false;
  for (const c of text) {
    if (c === '"') inLiteral = !inLiteral;
    else if (c === "\\" && inLiteral) return true;
  }
  return false;
}

export function classifyLogFilter(text: string): Classified {
  const parsed = grammar.parse(text);
  if (parsed.error !== undefined) return { status: 501, reason: parsed.reason };
  // Escapes in a literal (`\"`, `\\`, `\u…`) parse in CREST; what the log store matches them
  // against is unrecorded.
  if (escapeInLiteral(text)) return { status: 501, reason: "an escape sequence in a string literal" };
  let unmodelled: string | undefined;
  let measured500: string | undefined;
  const leaf = (field: string, op: string, value: unknown): void => {
    let problem: string | undefined;
    if (UNFILTERABLE.has(field)) {
      measured500 ??= `${field} cannot be filtered`;
    } else {
      // doc 08's 500 is a path it filters on, given without the leading slash. A path that would
      // be malformed with the slash too is the 501 it would be then.
      const slashed = field.startsWith("payload/") ? `/${field}` : field;
      if (!slashed.startsWith("/payload/") || slashed.split("/").slice(2).some((part) => part === "")) {
        problem = `the path ${field}`;
      } else if (field.includes("~")) {
        problem = `an escaped pointer ${field}`;
      } else if (slashed !== field) {
        measured500 ??= `${field} has no leading slash`;
      }
    }
    if (op !== "pr" && !COMPARISONS.has(op)) problem ??= `the operator ${op}`;
    else if (op !== "pr" && typeof value !== "string") problem ??= `a ${typeof value} literal`;
    // Unrecorded on the tenant, which may refuse it before reading any record.
    else if (op !== "pr" && value === "") problem ??= `${op} with an empty literal`;
    unmodelled ??= problem;
  };
  const walk = (node: Ast): void => {
    switch (node.kind) {
      case "and":
      case "or":
        walk(node.left);
        walk(node.right);
        return;
      case "not":
        walk(node.inner);
        return;
      case "pr":
        leaf(node.field, "pr", undefined);
        return;
      case "cmp":
        leaf(node.field, node.op, node.value);
        return;
      case "true":
      case "false":
        return;
    }
  };
  walk(parsed.ast);
  if (unmodelled !== undefined) return { status: 501, reason: unmodelled };
  if (measured500 !== undefined) return { status: 500, reason: measured500 };
  return { filter: { ast: parsed.ast } };
}

/** `true`, `false`, or what left a record's answer undecided. */
export type Verdict = boolean | { readonly unknown: string };

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

function compare(left: string, op: string, right: string): boolean {
  switch (op) {
    case "eq":
      return left === right;
    case "sw":
      return left.startsWith(right);
    default:
      return left.includes(right);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The case-fold readings crest-filter.cjs already distinguishes (its `transforms`): Java's
 * per-char `Character.toLowerCase`, and the full folds that map `ß` to `ss` and `ς` to `σ`.
 */
const UNICODE_FOLDS = [
  grammar.transforms.fullLower,
  grammar.transforms.foldLower,
  grammar.transforms.fullFold,
  grammar.transforms.charLower,
];

/**
 * What a leaf answers on a record: `true`, `false`, `null` (the SQL-style unknown the tenant
 * answers for `eq` and `co` on a JSON null, measured), or what nobody measured.
 */
type LeafAnswer = boolean | null | { readonly unknown: string };

function leaf(record: LogRecord, field: string, op: string, expected: string | undefined): LeafAnswer {
  // doc 08: plain-text payloads match no payload-field filter, so `!( … )` keeps them (measured).
  if (typeof record.payload === "string") return false;
  let value: unknown = record.payload;
  for (const part of field.split("/").slice(2)) {
    if (Array.isArray(value)) return { unknown: `${field} reaches through an array` };
    if (!isObject(value) || !Object.hasOwn(value, part)) return false;
    value = value[part];
  }
  // doc 08: a missing field is false, so `!( … )` keeps the record (measured).
  if (value === undefined) return false;
  // doc 08: on a JSON null, `pr` is true, `sw` is false, and `eq` and `co` are unknown.
  if (value === null) return op === "pr" ? true : op === "sw" ? false : null;
  if (Array.isArray(value)) return { unknown: `${field} ${op} on an array` };
  if (op === "pr") {
    return value === "" || (isObject(value) && Object.keys(value).length === 0)
      ? { unknown: `${field} pr on an empty value` }
      : true;
  }
  if (typeof value !== "string") return { unknown: `${field} ${op} on a ${typeof value}` };
  const wanted = expected as string;
  // Whether `co ""` matches everything, and `eq ""` an empty field, is unrecorded. An empty field
  // against a non-empty literal is false under any reading, so it stays decided.
  if (wanted === "") return { unknown: `${field} ${op} with an empty literal` };
  // doc 08 measured an ASCII case fold (`"warn"` matches `WARN`); beyond ASCII it is unrecorded,
  // so a record whose answer turns on it is undecided.
  const folded = compare(asciiLower(value), op, asciiLower(wanted));
  if (UNICODE_FOLDS.some((fold) => compare(fold(value), op, fold(wanted)) !== folded)) {
    return { unknown: `${field} ${op} turns on a case fold beyond ASCII` };
  }
  return folded;
}

/** Three-valued truth: `T`, `F`, and `N`, the measured unknown a JSON null gives `eq` and `co`. */
const T = 1;
const F = 2;
const N = 4;
const NOT = (a: number): number => (a === T ? F : a === F ? T : N);
const AND = (a: number, b: number): number => (a === F || b === F ? F : a === T && b === T ? T : N);
const OR = (a: number, b: number): number => (a === T || b === T ? T : a === F && b === F ? F : N);

/**
 * The truth values a node may take on a record, as a set (`T | F | N` bits). A measured leaf has
 * one; an unmeasured one may be any of the three on the tenant. `reason` names the unmeasured
 * leaf a set of more than one turns on.
 */
type Outcomes = { readonly values: number; readonly reason?: string | undefined };

const single = (values: number): boolean => values === T || values === F || values === N;

function combine(left: Outcomes, right: Outcomes, op: (a: number, b: number) => number): Outcomes {
  let values = 0;
  for (const a of [T, F, N]) {
    if ((left.values & a) === 0) continue;
    for (const b of [T, F, N]) if ((right.values & b) !== 0) values |= op(a, b);
  }
  const reason = (single(left.values) ? undefined : left.reason) ?? (single(right.values) ? undefined : right.reason);
  return { values, reason };
}

function outcomesOf(answer: LeafAnswer): Outcomes {
  if (answer === true) return { values: T };
  if (answer === false) return { values: F };
  if (answer === null) return { values: N };
  return { values: T | F | N, reason: answer.unknown };
}

/**
 * Whether `record` passes `filter`: kept only when the filter is true, dropped when it is false or
 * the measured unknown (doc 08: `!(eq on a null)` drops the record, `eq on a null or true` keeps
 * it), and undecided when the answer turns on a leaf nobody measured.
 */
export function matchesLogFilter(filter: LogFilter, record: LogRecord): Verdict {
  const evaluate = (node: Ast): Outcomes => {
    switch (node.kind) {
      case "true":
        return { values: T };
      case "false":
        return { values: F };
      case "not": {
        const inner = evaluate(node.inner);
        let values = 0;
        for (const a of [T, F, N]) if ((inner.values & a) !== 0) values |= NOT(a);
        return { values, reason: inner.reason };
      }
      case "and":
        return combine(evaluate(node.left), evaluate(node.right), AND);
      case "or":
        return combine(evaluate(node.left), evaluate(node.right), OR);
      case "pr":
        return outcomesOf(leaf(record, node.field, "pr", undefined));
      case "cmp":
        return outcomesOf(leaf(record, node.field, node.op, node.value as string));
    }
  };
  const { values, reason } = evaluate(filter.ast);
  if (values === T) return true;
  if ((values & T) === 0) return false;
  return { unknown: reason ?? "an unmeasured leaf" };
}
