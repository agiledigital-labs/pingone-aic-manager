/**
 * Loads the journeys file: one JSON document, the shape of `JourneyConfigInput`
 * (`realm`, `trees`, `nodes`, `scripts`) plus two optional keys:
 *
 * - `idm`: an IDM `ConfigInput` for nodes that read or write managed objects
 *   (default: no managed objects, no sync mappings);
 * - `engine`: the tenant settings every `JourneyEmulator` the driver makes is
 *   given (`EngineSettings`), validated here with each refusal named by its
 *   path in the file.
 *
 * The driver's own hooks (`http`, `logSink`, `now`, `origin`, `latencyMs`,
 * `failAt`) are not settings and cannot be set here; nor can `sessions` (a
 * per-request fixture) or the engine limits `maxTransitions` and `timeoutMs`.
 * The `aic journey pull` directory layout is not read; export it to this one
 * file first.
 */
import { readFileSync } from "node:fs";
import { JourneyConfig } from "../journey/config.ts";
import type { JourneyOptions } from "../journey/engine.ts";
import { declaredOutcomeProblem, type DeclaredOutcomes } from "../journey/options.ts";
import type { AttributePolicy, JourneyConfigInput, PasswordPolicy } from "../journey/types.ts";
import type { ConfigInput } from "../idm/types.ts";
import { Check } from "./check.ts";

/** The tenant settings a journeys file may carry for the engine. */
export type EngineSettings = Pick<
  JourneyOptions,
  "esv" | "esvUndeclared" | "declaredOutcomes" | "passwordPolicy" | "cookieName" | "termsAndConditions" | "attributePolicies"
>;

export type LoadedJourneys = { readonly config: JourneyConfig; readonly idm: ConfigInput; readonly engine: EngineSettings };

export class JourneysError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid journeys file:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "JourneysError";
    this.problems = problems;
  }
}

const REQUIREMENTS = ["REQUIRED", "VALID_EMAIL_ADDRESS_FORMAT"];
type Requirement = AttributePolicy["requirements"][number];

function esvMap(c: Check, value: unknown, path: string): Record<string, string | null> | undefined {
  const rec = c.object(value, path, Object.keys((value ?? {}) as object));
  if (rec === undefined) return undefined;
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string" || v === null) out[k] = v;
    else c.bad(`${path}[${JSON.stringify(k)}]`, "must be a string or null");
  }
  return out;
}

function passwordPolicy(c: Check, value: unknown, path: string): PasswordPolicy | undefined {
  const rec = c.object(value, path, ["minLength", "characterSets", "minCharacterSets"]);
  if (rec === undefined) return undefined;
  const whole = (k: string): number | undefined => {
    if (rec[k] === undefined) return undefined;
    const n = c.number(rec[k], `${path}.${k}`, 0, 1e6);
    if (n !== undefined && !Number.isInteger(n)) c.bad(`${path}.${k}`, "must be a whole number");
    return n;
  };
  const minLength = whole("minLength");
  const minCharacterSets = whole("minCharacterSets");
  let characterSets: string[] | undefined;
  if (rec["characterSets"] !== undefined) {
    const arr = c.array(rec["characterSets"], `${path}.characterSets`) ?? [];
    characterSets = [];
    for (const [i, s] of arr.entries()) {
      if (typeof s === "string" && /^\d+:./su.test(s)) characterSets.push(s);
      else c.bad(`${path}.characterSets[${i}]`, 'must be "<count>:<characters>", such as "0:abc"');
    }
  }
  return {
    ...(minLength === undefined ? {} : { minLength }),
    ...(characterSets === undefined ? {} : { characterSets }),
    ...(minCharacterSets === undefined ? {} : { minCharacterSets }),
  };
}

function attributePolicies(c: Check, value: unknown, path: string): Record<string, AttributePolicy> | undefined {
  const rec = c.object(value, path, Object.keys((value ?? {}) as object));
  if (rec === undefined) return undefined;
  const out: Record<string, AttributePolicy> = {};
  for (const [name, raw] of Object.entries(rec)) {
    const p = `${path}[${JSON.stringify(name)}]`;
    const a = c.object(raw, p, ["policies", "requirements"]);
    if (a === undefined) continue;
    const policies = c.object(a["policies"], `${p}.policies`, Object.keys((a["policies"] ?? {}) as object));
    const reqs = c.array(a["requirements"], `${p}.requirements`) ?? [];
    const requirements: Requirement[] = [];
    for (const [i, r] of reqs.entries()) {
      if (typeof r === "string" && REQUIREMENTS.includes(r)) requirements.push(r as Requirement);
      else c.bad(`${p}.requirements[${i}]`, `must be one of ${REQUIREMENTS.join(", ")} (no other requirement is modelled)`);
    }
    if (policies !== undefined) out[name] = { policies, requirements };
  }
  return out;
}

/** Validates the `engine` key. `nodeIds` are every node the journeys define, for `declaredOutcomes`. */
export function engineSettings(c: Check, value: unknown, nodeIds: ReadonlySet<string>): EngineSettings {
  const path = "engine";
  const rec = c.object(value, path, ["esv", "esvUndeclared", "declaredOutcomes", "passwordPolicy", "cookieName", "termsAndConditions", "attributePolicies"]);
  if (rec === undefined) return {};
  const out: { -readonly [K in keyof EngineSettings]: EngineSettings[K] } = {};
  if (rec["esv"] !== undefined) {
    const esv = esvMap(c, rec["esv"], `${path}.esv`);
    for (const name of Object.keys(esv ?? {})) {
      if (!/^esv\.[a-z0-9][a-z0-9.-]*$/.test(name)) c.bad(`${path}.esv[${JSON.stringify(name)}]`, 'must be a full ESV name such as "esv.my.variable"');
    }
    if (esv !== undefined) out.esv = esv;
  }
  if (rec["esvUndeclared"] !== undefined) {
    const mode = rec["esvUndeclared"];
    if (mode === "error" || mode === "absent") out.esvUndeclared = mode;
    else c.bad(`${path}.esvUndeclared`, 'must be "error" or "absent"');
  }
  if (rec["declaredOutcomes"] !== undefined) {
    const declared = c.object(rec["declaredOutcomes"], `${path}.declaredOutcomes`, Object.keys((rec["declaredOutcomes"] ?? {}) as object));
    for (const [id, outcome] of Object.entries(declared ?? {})) {
      const wrong = declaredOutcomeProblem(outcome);
      if (wrong) c.bad(`${path}.declaredOutcomes[${JSON.stringify(id)}]${wrong.at}`, wrong.problem);
      if (!nodeIds.has(id)) c.bad(`${path}.declaredOutcomes[${JSON.stringify(id)}]`, "names no node in the journeys");
    }
    if (declared !== undefined) out.declaredOutcomes = declared as Record<string, DeclaredOutcomes>;
  }
  if (rec["passwordPolicy"] !== undefined) {
    const policy = passwordPolicy(c, rec["passwordPolicy"], `${path}.passwordPolicy`);
    if (policy !== undefined) out.passwordPolicy = policy;
  }
  if (rec["cookieName"] !== undefined) {
    const name = c.string(rec["cookieName"], `${path}.cookieName`);
    if (name !== undefined) out.cookieName = name;
  }
  if (rec["termsAndConditions"] !== undefined) {
    const t = c.object(rec["termsAndConditions"], `${path}.termsAndConditions`, ["version", "terms", "createDate"]);
    if (t !== undefined) {
      const version = c.string(t["version"], `${path}.termsAndConditions.version`);
      const terms = c.string(t["terms"], `${path}.termsAndConditions.terms`);
      const createDate = c.string(t["createDate"], `${path}.termsAndConditions.createDate`);
      if (version !== undefined && terms !== undefined && createDate !== undefined) out.termsAndConditions = { version, terms, createDate };
    }
  }
  if (rec["attributePolicies"] !== undefined) {
    const policies = attributePolicies(c, rec["attributePolicies"], `${path}.attributePolicies`);
    if (policies !== undefined) out.attributePolicies = policies;
  }
  return out;
}

export function parseJourneys(text: string): LoadedJourneys {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`journeys file: not JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("journeys file: must be a JSON object");
  const { idm, engine, ...rest } = value as Record<string, unknown>;
  const config = new JourneyConfig(rest as unknown as JourneyConfigInput);
  let settings: EngineSettings = {};
  if (engine !== undefined) {
    // A page's children are not in their tree's node map, only in the `nodes` buckets, and the engine
    // honours a declaration on one (or refuses it, for a ValidatedUsernameNode); so both places name a node.
    const nodeIds = new Set([
      ...Object.values(config.trees).flatMap((tree) => Object.keys(tree.nodes)),
      ...Object.values(config.nodes).flatMap((bucket) => Object.keys(bucket ?? {})),
    ]);
    const c = new Check();
    settings = engineSettings(c, engine, nodeIds);
    if (c.problems.length > 0) throw new JourneysError(c.problems);
  }
  return { config, idm: (idm as ConfigInput | undefined) ?? { sync: { mappings: [] }, managed: { objects: [] } }, engine: settings };
}

/** `parseJourneys` on a file; a refusal's problems are prefixed with the file's path. */
export function loadJourneys(path: string): LoadedJourneys {
  try {
    return parseJourneys(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof JourneysError) throw new JourneysError(error.problems.map((p) => `${path}: ${p}`));
    throw error;
  }
}
