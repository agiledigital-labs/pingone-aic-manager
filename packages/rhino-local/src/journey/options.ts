/** The two journey options a test writes by hand most, checked and put in one form when the emulator is built. */
import type { JsonValue } from "../protocol.ts";
import { isDocument } from "../idm/document.ts";

/**
 * What a node the emulator does not run did: the outcome it took and the state it left. Each key
 * replaces the state's whole value, `objectAttributes` included, before the outcome is followed.
 */
export type DeclaredOutcome = {
  outcome: string;
  shared?: Readonly<Record<string, JsonValue>>;
  transient?: Readonly<Record<string, JsonValue>>;
};

/** What a declared node did: the same each time a journey reaches it, or one entry for each time in turn. */
export type DeclaredOutcomes = string | DeclaredOutcome | readonly (string | DeclaredOutcome)[];

const FIELDS = ["outcome", "shared", "transient"];

/** Why `value` is not what a declared node did, or undefined when it is. `at` is the field at fault. */
export function declaredOutcomeProblem(value: unknown): { at: string; problem: string } | undefined {
  if (!Array.isArray(value)) return visitProblem(value);
  if (value.length === 0) return { at: "", problem: "must hold an outcome for each visit" };
  for (const [index, visit] of value.entries()) {
    const wrong = visitProblem(visit);
    if (wrong) return { at: `[${index}]${wrong.at}`, problem: wrong.problem };
  }
  return undefined;
}

function visitProblem(value: unknown): { at: string; problem: string } | undefined {
  if (typeof value === "string") return undefined;
  if (!isDocument(value)) return { at: "", problem: "must be a string, an object with an outcome, or a list of them, one for each visit" };
  const unknown = Object.keys(value).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) return { at: `.${unknown}`, problem: "unknown field" };
  if (typeof value.outcome !== "string") return { at: ".outcome", problem: "must be a string" };
  const state = ["shared", "transient"].find((key) => Object.hasOwn(value, key) && !isDocument(value[key]));
  return state === undefined ? undefined : { at: `.${state}`, problem: "must be an object" };
}

const visit = (value: string | DeclaredOutcome): DeclaredOutcome => typeof value === "string" ? { outcome: value } : structuredClone(value);

export function declaredOutcomes(given: Readonly<Record<string, DeclaredOutcomes>> = {}): Readonly<Record<string, DeclaredOutcome | readonly DeclaredOutcome[]>> {
  return Object.freeze(Object.fromEntries(Object.entries(given).map(([id, value]) => {
    const wrong = declaredOutcomeProblem(value);
    if (wrong) throw new TypeError(`declaredOutcomes[${JSON.stringify(id)}]${wrong.at} ${wrong.problem}`);
    return [id, Array.isArray(value) ? (value as (string | DeclaredOutcome)[]).map(visit) : visit(value as string | DeclaredOutcome)];
  })));
}

/** ESVs by full name. `defineSuite` names one by what follows `esv.`, a script by all of it; both are taken. */
export function esvByFullName(given: Readonly<Record<string, string | null>> = {}): Readonly<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(given)) {
    if (name.startsWith("esv-"))
      throw new TypeError(`esv[${JSON.stringify(name)}] looks like a management API id; use the name in the script's systemEnv.getProperty call`);
    const full = name.startsWith("esv.") ? name : `esv.${name}`;
    if (Object.hasOwn(out, full)) throw new TypeError(`esv names ${full} twice, with and without its prefix`);
    out[full] = value;
  }
  return Object.freeze(out);
}
