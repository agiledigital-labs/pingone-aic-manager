/** What a managed query's filter means: the leaves it reads, and how AIC compares strings, numbers and lists. */
import type { JsonValue } from "../protocol.ts";
import type { JsonStorage } from "./config.ts";
import { isDocument } from "./document.ts";
import { invalidInput, missing } from "./errors.ts";
import { type Filter, type Operator, type RuleDimension, type StringPolicy, type StringRule, fieldRule, negationNeedsValue, pointerParts } from "./filter.ts";
import type { Evidence } from "./provenance.ts";
import type { Document } from "./types.ts";

/** Whether a leaf that matches nothing can only take rows away from the filter's answer. */
export function positive(filter: Filter): boolean {
  switch (filter.kind) {
    case "and": case "or": return positive(filter.left) && positive(filter.right);
    case "not": return false;
    default: return true;
  }
}

/** Whether every leaf on `field` is `<property>/_refResourceId eq "..."`. */
export function comparesEqual(filter: Filter, field: string): boolean {
  switch (filter.kind) {
    case "and": case "or": return comparesEqual(filter.left, field) && comparesEqual(filter.right, field);
    case "not": return comparesEqual(filter.inner, field);
    case "pr": return filter.field !== field;
    case "cmp": return filter.field !== field || (filter.op === "eq" && pointerParts(field).length === 2 && pointerParts(field)[1] === "_refResourceId");
    default: return true;
  }
}

/** `row` with each named list of links as one object holding the ids, which is how such a filter reads it. */
export function listedIds(row: Document, names: readonly string[]): Document {
  if (names.length === 0) return row;
  const view: Document = { ...row };
  for (const name of names) if (Array.isArray(view[name])) {
    view[name] = { _refResourceId: view[name].flatMap((one) => isDocument(one) && typeof one._refResourceId === "string" ? [one._refResourceId] : []) };
  }
  return view;
}

export function filterFields(filter: Filter): string[] {
  switch (filter.kind) {
    case "and": case "or": return [...filterFields(filter.left), ...filterFields(filter.right)];
    case "not": return filterFields(filter.inner);
    case "pr": case "cmp": return [filter.field];
    default: return [];
  }
}

export function integer(value: JsonValue | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const number = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 0) throw invalidInput("Invalid non-negative integer query parameter");
  return number;
}

const QUERY_SOURCE = "docs/api/10-managed-objects.md (eq/gt/lt ignore case and edge spaces, 2026-11-04)";
// Probed 2026-11-04 with a case-swapped eq; every one folded (doc 10).
const CASE_PROBED = ["givenName", "sn", "description", "frIndexedString1", "frUnindexedString1"];
const ORDERING = ["gt", "ge", "lt", "le"];
const NEGATED = "docs/api/10-managed-objects.md (Negating a comparison on an absent value, 2026-12-29)";

/**
 * Letter case and edge spaces in string comparisons, from doc 10 (2026-11-04). Only `alpha_user`
 * was probed. Its probes span indexed, unindexed and `description` properties and all folded, which
 * is LDAP caseIgnoreMatch / caseIgnoreOrderingMatch on the DS repository; the unprobed rest of
 * `alpha_user` is assumed to share that rule. `co`/`sw` and every other managed type were not
 * probed, and either guess can be a false pass there (a folding guess passes a "not found" test,
 * an exact guess a `false`-branch test), so a record whose answer turns on them is missing.
 */
export function stringPolicy(type: string, evidence: Evidence, jsonStored: (field: string) => JsonStorage): StringPolicy {
  const name = (field: string) => field.replace(/^\//, "");
  return {
    rules(_field, op): Record<RuleDimension, StringRule> {
      if (type !== "alpha_user" || op === "co" || op === "sw") return { case: "unknown", space: "unknown" };
      return { case: "fold", space: "fold" };
    },
    // Round-5 P2-1: measured on alpha_user frIndexedInteger1, an LDAP integer attribute, so the
    // quoted text reaches DS as an integer assertion. Generic types and alpha_user custom_*
    // properties are JSON in DS (caseIgnoreJsonQueryMatch), where coercion is unmeasured.
    quotedInteger(field) {
      const f = name(field);
      if (type !== "alpha_user" || f.startsWith("custom_") || f.includes("/")) return false;
      if (f === "frIndexedInteger1") {
        evidence.measured("eq on alpha_user frIndexedInteger1 matches a quoted integer", "docs/api/10-managed-objects.md (A number matches quoted or unquoted)");
      } else {
        evidence.assumed(`eq on alpha_user ${f} matches a quoted integer like frIndexedInteger1`);
      }
      return true;
    },
    // Round-5 P3-5: nothing measured these beyond the unquoted frIndexedInteger1 eq.
    scalar(field, op, kind) {
      const f = name(field);
      if (kind === "number" && op === "eq" && type === "alpha_user" && f === "frIndexedInteger1") {
        evidence.measured("eq on alpha_user frIndexedInteger1 matches an unquoted integer", "docs/api/10-managed-objects.md (A number matches quoted or unquoted)");
      } else if (kind === "number") {
        evidence.assumed(`${op} on a number property compares JSON numbers numerically`);
      } else {
        evidence.assumed("eq on a boolean property compares JSON booleans");
      }
    },
    // telephoneNumber, the time and integer attributes, the multivalued `pr` rule
    // (crest-filter.cjs `fieldRule`), and a generic type's JSON-stored property: `json` for the
    // measured `managed/*` shape, `jsonOwn` for a type with its own genericMapping entry.
    rule: (field) => {
      const stored = jsonStored(name(field));
      return fieldRule(type, name(field)) ?? (stored === "wildcard" ? "json" : stored === "own" ? "jsonOwn" : null);
    },
    negatedAbsent(field) {
      if (negationNeedsValue(type, field)) {
        evidence.measured("a negated ordering on its own does not match a user record without the property", NEGATED);
        return false;
      }
      const behavior = "an ordering under ! matches a record without the property";
      if (jsonStored(name(field)) === "wildcard") evidence.measured(`${behavior}, on a JSON-stored type`, NEGATED);
      else evidence.assumed(`${behavior}, as on a type under managed/*`);
      return true;
    },
    label(provenance, behavior, source) {
      if (provenance === "measured") evidence.measured(behavior, source);
      else evidence.assumed(behavior);
    },
    used(field, op, dimension) {
      const f = name(field);
      if (dimension === "case") {
        if (op === "eq" && (f === "mail" || f === "userName")) {
          evidence.measured("eq on alpha_user mail and userName ignores letter case",
            "docs/api/10-managed-objects.md (eq on mail and userName is case-insensitive, 2026-11-04)");
        } else if (op === "eq" && CASE_PROBED.includes(f)) {
          evidence.measured(`eq on alpha_user ${CASE_PROBED.join(", ")} ignores letter case`, QUERY_SOURCE);
        } else if (f === "userName" && op !== "le") {
          evidence.measured("gt, ge and lt on alpha_user userName ignore letter case", QUERY_SOURCE);
        } else {
          evidence.assumed(`${op} on alpha_user ${f} ignores letter case: unprobed, assumed like the probed properties`);
        }
      } else if (op === "eq" && (f === "mail" || f === "userName")) {
        evidence.measured("eq on alpha_user mail and userName ignores leading and trailing spaces", QUERY_SOURCE);
      } else {
        evidence.assumed(`${op} on alpha_user ignores leading and trailing spaces like eq on mail and userName`);
      }
    },
    ordered() {
      // Only same-case letters were ordered on the tenant (userName gt "<p>-alicd"); punctuation
      // against folded letters and non-ASCII collation were not.
      evidence.assumed("string ordering compares UTF-16 code units after the case and space rules");
    },
    unknown(field, op, dimension): never {
      const what = {
        case: `${ORDERING.includes(op as Operator) ? "order" : "match"} turns on letter case`,
        space: "match turns on leading, trailing or repeated spaces or non-U+0020 whitespace",
        unicode: "match turns on Unicode normalisation or characters RFC 4518 maps to nothing",
        type: "match compares different JSON types, or an object or null element, which nothing measured",
        presence: "answer for an empty string, array or object is unmeasured",
        rule: "field's DS matching rule is not caseIgnoreMatch (telephone, time or integer), and the probes measured neither this field nor this operator and literal form",
        path: "pointer reads through an array, measured only as a bare eq reached through and alone",
      }[dimension];
      return missing(evidence, `query ${op} whose ${what}: ${type} ${field}`, "openidm-query-filter");
    },
  };
}
