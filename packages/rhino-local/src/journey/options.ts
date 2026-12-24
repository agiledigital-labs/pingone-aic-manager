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

const FIELDS = ["outcome", "shared", "transient"];

/** Why `value` is not a declared outcome, or undefined when it is one. `at` is the field at fault. */
export function declaredOutcomeProblem(value: unknown): { at: string; problem: string } | undefined {
  if (typeof value === "string") return undefined;
  if (!isDocument(value)) return { at: "", problem: "must be a string, or an object with an outcome" };
  const unknown = Object.keys(value).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) return { at: `.${unknown}`, problem: "unknown field" };
  if (typeof value.outcome !== "string") return { at: ".outcome", problem: "must be a string" };
  const state = ["shared", "transient"].find((key) => Object.hasOwn(value, key) && !isDocument(value[key]));
  return state === undefined ? undefined : { at: `.${state}`, problem: "must be an object" };
}

export function declaredOutcomes(given: Readonly<Record<string, string | DeclaredOutcome>> = {}): Readonly<Record<string, DeclaredOutcome>> {
  return Object.freeze(Object.fromEntries(Object.entries(given).map(([id, value]) => {
    const wrong = declaredOutcomeProblem(value);
    if (wrong) throw new TypeError(`declaredOutcomes[${JSON.stringify(id)}]${wrong.at} ${wrong.problem}`);
    return [id, typeof value === "string" ? { outcome: value } : structuredClone(value)];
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
