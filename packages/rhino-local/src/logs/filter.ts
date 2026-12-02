/**
 * The `_queryFilter` the emulated `GET /monitoring/logs` evaluates: what docs/api/08-logs.md
 * ("Filtering logs on the server", verified 2026-12-02) records the tenant honouring, and nothing
 * wider.
 *
 * Recorded, and evaluated here: `eq`, `sw`, `co`, `pr`, `and`, `or`, `!( … )`, `true` and `false`
 * on `/payload/…` paths, nested ones included; matching is case-insensitive; a plain-text payload
 * matches no payload-field filter; the filter applies before paging. Recorded failing, and answered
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

export function classifyLogFilter(text: string): Classified {
  // Escapes in a literal (`\"`, `\\`, `\u…`) parse in CREST; what the log store matches them
  // against is unrecorded.
  if (text.includes("\\")) return { status: 501, reason: "an escape sequence in a string literal" };
  const parsed = grammar.parse(text);
  if (parsed.error !== undefined) return { status: 501, reason: parsed.reason };
  let unmodelled: string | undefined;
  let measured500: string | undefined;
  const leaf = (field: string, op: string, value: unknown): void => {
    let problem: string | undefined;
    if (field.startsWith("payload/")) {
      measured500 ??= `${field} has no leading slash`;
    } else if (UNFILTERABLE.has(field)) {
      measured500 ??= `${field} cannot be filtered`;
    } else if (!field.startsWith("/payload/") || field.split("/").slice(2).some((part) => part === "")) {
      problem = `the path ${field}`;
    } else if (field.includes("~")) {
      problem = `an escaped pointer ${field}`;
    }
    if (op !== "pr" && !COMPARISONS.has(op)) problem ??= `the operator ${op}`;
    else if (op !== "pr" && typeof value !== "string") problem ??= `a ${typeof value} literal`;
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

function leaf(record: LogRecord, field: string, op: string, expected: string | undefined): Verdict {
  // doc 08: plain-text payloads match no payload-field filter.
  if (typeof record.payload === "string") return false;
  let value: unknown = record.payload;
  for (const part of field.split("/").slice(2)) {
    if (Array.isArray(value)) return { unknown: `${field} reaches through an array` };
    if (!isObject(value) || !Object.hasOwn(value, part)) return false;
    value = value[part];
  }
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return { unknown: `${field} ${op} on an array` };
  if (op === "pr") {
    return value === "" || (isObject(value) && Object.keys(value).length === 0)
      ? { unknown: `${field} pr on an empty value` }
      : true;
  }
  if (typeof value !== "string") return { unknown: `${field} ${op} on a ${typeof value}` };
  const wanted = expected as string;
  // doc 08 measured an ASCII case fold (`"warn"` matches `WARN`); beyond ASCII it is unrecorded,
  // so a record whose answer turns on it is undecided.
  const folded = compare(asciiLower(value), op, asciiLower(wanted));
  if (folded !== compare(value.toLowerCase(), op, wanted.toLowerCase())) {
    return { unknown: `${field} ${op} turns on a case fold beyond ASCII` };
  }
  return folded;
}

/** Whether `record` passes `filter`. `and`, `or` and `!` are Kleene over undecided leaves. */
export function matchesLogFilter(filter: LogFilter, record: LogRecord): Verdict {
  const evaluate = (node: Ast): Verdict => {
    switch (node.kind) {
      case "true":
        return true;
      case "false":
        return false;
      case "not": {
        const inner = evaluate(node.inner);
        return typeof inner === "boolean" ? !inner : inner;
      }
      case "and": {
        const left = evaluate(node.left);
        if (left === false) return false;
        const right = evaluate(node.right);
        return right === false ? false : left === true ? right : left;
      }
      case "or": {
        const left = evaluate(node.left);
        if (left === true) return true;
        const right = evaluate(node.right);
        return right === true ? true : left === false ? right : left;
      }
      case "pr":
        return leaf(record, node.field, "pr", undefined);
      case "cmp":
        return leaf(record, node.field, node.op, node.value as string);
    }
  };
  return evaluate(filter.ast);
}
