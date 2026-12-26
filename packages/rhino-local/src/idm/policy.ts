/**
 * IDM's schema policies, for a write the caller supplied no `PolicyEvaluator` for (E15a, E17).
 *
 * On AIC every managed write runs `policy.js`, which builds its policies from the schema and from
 * each property's `policies` list. The emulator does not run `policy.js` (it is not supplied, and it
 * reads `config/policy`, which the emulator does not take), so this module emulates what was measured
 * and faults the rest, naming the property.
 *
 * Measured over REST and from an IDM script on create, PUT and PATCH alike (docs/api/10-managed-objects.md:
 * the 2026-11-08 probes, and "What each schema key does", 2026-12-24):
 *
 * - **Every failing requirement is an entry of its own.** Properties are listed in schema order on a
 *   create or PUT, and in operation order on a PATCH.
 * - **Within a property the order is** `NOT_NULL`, the schema's `minLength` (`REQUIRED` for a null or
 *   empty string, then `MIN_LENGTH`), `pattern`, `enum`, `VALID_TYPE`, then `policies` as listed.
 * - **Only the top-level property's `type` is checked.** Every JSON number is `"number"` to the
 *   check, so a declared `integer` refuses `3`. Nothing under `properties` or `items` is enforced but
 *   a top-level array's `items.enum`.
 * - **A null passes the type check only when `schema.required` exists and does not name the
 *   property**, or the type list includes `"null"`. A null on a property with a non-null `default` is
 *   `NOT_NULL` as well.
 * - **An absent property named in `schema.required` is one `REQUIRED`**, and none of its other policies
 *   run. On a PUT, one that declares a `default` may be left out (the default isn't applied again).
 * - **A PATCH `remove` is `REQUIRED`** on a required property and on any that declares a `default`, a
 *   null one included, and accepted on every other.
 * - **`default: null`** is applied as a stored null and gives no `NOT_NULL`. On an array the null, sent
 *   or applied, is stored as `[]`.
 *
 * Pure: the caller decides what an outcome does to the request.
 */
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "../protocol.ts";
import { isDocument } from "./document.ts";
import { validEmail } from "./email.ts";
import { pointerParts } from "./filter.ts";
import type { Document, ManagedType, PropertyConfig } from "./types.ts";
import { mistyped, relation, relationship } from "./relationships.ts";
import { unsetRelationship } from "./visibility.ts";

export type PolicyFaultId = "idm-policy/not-null" | "idm-policy/valid-type" | "idm-policy/required" | "idm-policy/unmeasured";

/** One failing requirement, its keys in the order AIC serialises them. */
export type Requirement = Document & { readonly policyRequirement: string };
/** One `failedPolicyRequirements` entry. */
export type FailedRequirement = { readonly policyRequirements: readonly [Requirement]; readonly property: string };

export type ImplicitPolicyVerdict =
  /** The write passes. `measured`/`assumed` name the policy outcomes it relied on. */
  | { readonly kind: "pass"; readonly measured: readonly string[]; readonly assumed: readonly string[] }
  /** The measured refusal: emulate it with {@link policyRefusalDetail}. */
  | { readonly kind: "refuse"; readonly failed: readonly FailedRequirement[]; readonly measured: readonly string[]; readonly assumed: readonly string[] }
  | { readonly kind: "fault"; readonly id: PolicyFaultId; readonly reason: string };

export type UsernameTaken = (name: string, value: string) => boolean | undefined;

export type PolicyWrite = {
  /** A create, whose omitted properties have had their defaults applied. */
  readonly creating: boolean;
  /** The PATCH's previous record. PATCH policy covers only what it writes (doc 10, enum table). */
  readonly patchedFrom?: Document;
  /** The PATCH's operations, for the properties they name even where the value is unchanged. */
  readonly operations?: JsonValue;
  /** Properties whose value this create took from their `default`, not from the request. */
  readonly applied?: readonly string[];
  /**
   * Whether another record of the type holds this value in the property, ignoring case; undefined
   * where that turns on spaces or Unicode forms and the property is not a user's `userName`. `valid-username` asks it on any type.
   */
  readonly usernameTaken?: UsernameTaken;
  /** Omitted properties the PUT leaves as they were stored. */
  readonly kept?: readonly string[];
};

/** Assumed for every write judged here. */
export const ASSUMED_POLICY = "policy.js not run: no config/policy resource policies apply to this write";

/** Evidence lines, one per measured outcome (source: {@link POLICY_SOURCE}). */
export const POLICY_MEASURED = {
  topLevelType: "policy checks a top-level property's type: a mismatch is 403 VALID_TYPE",
  nestedUnchecked: "schemas under properties and items are stored and not enforced, but for a top-level array's items.enum",
  nullAccepted: "a null on an undefaulted property is accepted and stored as null when schema.required exists and omits it",
  nullRefused: "a null fails VALID_TYPE when schema.required is missing or names the property",
  notNull: "explicit null on a property with a non-null default is refused NOT_NULL",
  nullDefault: "default: null is applied as a stored null, and a null on that property is accepted with no NOT_NULL, when schema.required exists",
  optionalRemove: "PATCH remove of an undefaulted, non-required property is accepted and the key removed",
  removeRequired: "PATCH remove of a required property, or of one that declares a default, is refused REQUIRED",
  required: "an absent property named in schema.required is refused with one REQUIRED",
  requiredDefaultPut: "a PUT may omit a required property that declares a default, which is not applied again",
  nullDefaultNoRequired: "with no required array, a string declaring default: null stores null when omitted and refuses an explicit null VALID_TYPE",
  arrayNullDefault: "an array declaring default: null stores [] for one omitted on a create, and for a null sent on a create or PUT unless it is required",
  policiesNumber: "cannot-contain-characters, valid-email-address-format and valid-username accept a number",
  policiesNotText: "on a value that is not a string, not-empty refuses only an empty list the request sent, and the length policies refuse nothing",
  schemaKeys: "minLength, pattern and enum on a top-level property are enforced",
  regexpMatches: "regexpMatches searches a non-empty string for the regexp under its flags, and refuses MATCH_REGEXP",
  policies: "a property's policies are enforced in the order they are listed",
  username: "valid-username refuses a value another record of the type holds in that property, ignoring case, on any type",
  usernameSpelling: "for a user's userName, valid-username also ignores leading, trailing and repeated white space and Unicode compatibility forms",
  lengthAfterRequired: "minimum-length and maximum-length refuse a null or empty string only once the property has failed REQUIRED (minimum-length refuses an empty string anyway)",
} as const;

/** Assumed with {@link POLICY_MEASURED.arrayNullDefault}: when, relative to the hooks, the null becomes `[]`. */
export const ARRAY_NULL_TIMING = "an array's null default becomes [] before the hooks run (only the stored value was measured)";

/** Whether {@link POLICY_MEASURED.usernameSpelling} holds for this property: measured on alpha_user, assumed of bravo_user. */
export const spellingKnown = (type: string, name: string): boolean => name === "userName" && (type === "alpha_user" || type === "bravo_user");

/** An array property whose null is stored as `[]` (measured with a `required` array only). */
export function emptyOnNull(type: ManagedType, name: string, config: PropertyConfig, applied: boolean): boolean {
  const { required } = type.schema;
  return config.type === "array" && Object.hasOwn(config, "default") && config.default === null && Array.isArray(required) && (applied || !required.includes(name));
}
export const POLICY_SOURCE = "docs/api/10-managed-objects.md";

/** Declared types a top-level mismatch was measured for. */
const MEASURED_TYPES = new Set(["string", "object", "array", "boolean", "number", "integer"]);

/** The refusal body's `detail`: the measured envelope, one entry per failing requirement. */
export function policyRefusalDetail(failed: readonly FailedRequirement[]): Document {
  return { result: false, failedPolicyRequirements: failed as unknown as JsonValue[] };
}

export function jsonType(value: JsonValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Top-level properties this write submits to policy, in the order AIC lists their refusals. */
function written(type: ManagedType, object: Document, write: PolicyWrite): { names: string[]; byHook: ReadonlySet<string> } {
  const declared = Object.keys(type.schema.properties);
  const before = write.patchedFrom;
  if (before === undefined) return { names: declared, byHook: new Set() };
  const named = new Set<string>();
  if (Array.isArray(write.operations)) for (const op of write.operations) {
    if (isDocument(op) && typeof op.field === "string") {
      const name = op.field.startsWith("/") ? pointerParts(op.field)[0] ?? "" : op.field;
      if (declared.includes(name)) named.add(name);
    }
  }
  const byHook = declared.filter((name) => !named.has(name) &&
    (Object.hasOwn(object, name) !== Object.hasOwn(before, name) || !isDeepStrictEqual(object[name], before[name])));
  return { names: [...named, ...byHook], byHook: new Set(byHook) };
}

/** Raised inside this module where a rule reaches something unmeasured, and returned as a fault verdict. */
class Unmeasured extends Error {
  readonly id: PolicyFaultId;
  constructor(id: PolicyFaultId, reason: string) { super(reason); this.id = id; }
}
const unmeasured = (id: PolicyFaultId, reason: string): never => { throw new Unmeasured(id, reason); };

type Context = {
  readonly type: ManagedType;
  readonly write: PolicyWrite;
  readonly measured: Set<string>;
  readonly assumed: Set<string>;
};

const lengthOf = (path: string, key: string, value: unknown): number => {
  const length = typeof value === "number" || typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(length) && length >= 0 ? length : unmeasured("idm-policy/unmeasured", `${path} declares ${key} ${JSON.stringify(value)}, which is not a length`);
};

/** The schema's `pattern`, a search with JavaScript's own syntax. */
function matches(path: string, pattern: unknown, value: string, flags = ""): boolean {
  // Rhino compiles it on AIC, and has none of these.
  if (typeof pattern !== "string" || /\(\?<|\\[pPk]/.test(pattern)) return unmeasured("idm-policy/unmeasured", `${path} declares a pattern the tenant's script engine may not read: ${JSON.stringify(pattern)}`);
  try { return new RegExp(pattern, flags).test(value); }
  catch { return unmeasured("idm-policy/unmeasured", `${path} declares an invalid pattern: ${JSON.stringify(pattern)}`); }
}

const isScalar = (value: unknown): boolean => value === null || typeof value !== "object";

function enumFails(path: string, allowed: unknown, value: JsonValue): boolean {
  if (!Array.isArray(allowed) || !allowed.every(isScalar) || !isScalar(value)) {
    return unmeasured("idm-policy/unmeasured", `${path} is checked against the enum ${JSON.stringify(allowed)}; an object or list as a value is unmeasured`);
  }
  return !allowed.includes(value);
}

/** The parameters each measured policy was declared with. */
const POLICY_PARAMS: Readonly<Record<string, readonly string[]>> = {
  "not-empty": [], "minimum-length": ["minLength"], "maximum-length": ["maxLength"],
  "cannot-contain-characters": ["forbiddenChars"], "valid-email-address-format": [], "valid-username": [],
  regexpMatches: ["regexp", "flags"],
};

/** What a `policies` entry declares that no probe covered. */
function unprobed(declaration: unknown): string | undefined {
  const policy = isDocument(declaration) ? declaration : {};
  const id = String(policy.policyId);
  if (!Object.hasOwn(POLICY_PARAMS, id)) return `policy ${id}, whose rule is not measured`;
  if (policy.params !== undefined && !isDocument(policy.params)) return `policy ${id} with params that are not an object, which no probe covered`;
  const other = [...Object.keys(policy).filter((key) => key !== "policyId" && key !== "params"),
    ...Object.keys(policy.params ?? {}).filter((key) => !POLICY_PARAMS[id]!.includes(key)).map((key) => `params.${key}`)];
  return other.length > 0 ? `policy ${id} with ${other.join(", ")}, which no probe covered` : undefined;
}

/** What a `policies` entry says, or a fault where no probe covered it: checked whatever the value is. */
function declared(path: string, declaration: unknown): { id: string; params: Document; length: number; characters: string[] } {
  const odd = unprobed(declaration);
  if (odd !== undefined) unmeasured("idm-policy/unmeasured", `${path} declares ${odd}`);
  const policy = declaration as Document;
  const id = String(policy.policyId);
  const params = isDocument(policy.params) ? policy.params : {};
  const lengthKey = id === "minimum-length" ? "minLength" : id === "maximum-length" ? "maxLength" : undefined;
  const length = lengthKey === undefined ? NaN : lengthOf(`${path} policy ${id}`, lengthKey, params[lengthKey]);
  const forbidden = params.forbiddenChars;
  if (id !== "cannot-contain-characters") return { id, params, length, characters: [] };
  if (Array.isArray(forbidden) && forbidden.every((character) => typeof character === "string")) return { id, params, length, characters: forbidden as string[] };
  return unmeasured("idm-policy/unmeasured", `${path} declares ${id} without a list of forbiddenChars`);
}

/** The requirements an explicit `policies` entry fails, given whether the property has already failed `REQUIRED`. */
function explicitPolicy(context: Context, name: string, path: string, declaration: unknown, value: JsonValue, refused: boolean): Requirement[] {
  const { id, params, length, characters } = declared(path, declaration);
  const text = typeof value === "string" ? value : undefined;
  if (value !== null && text === undefined) {
    if (Number.isNaN(length) && id !== "not-empty") {
      if (typeof value === "number") context.measured.add(POLICY_MEASURED.policiesNumber);
      else context.assumed.add(`policy ${id} adds nothing for a value that is not a string`);
      return [];
    }
    context.measured.add(POLICY_MEASURED.policiesNotText);
    // An empty list the property's own default put there, `null` or `[]`, is not judged.
    const empty = id === "not-empty" && Array.isArray(value) && value.length === 0 && !(context.write.applied ?? []).includes(name);
    return empty ? [{ policyRequirement: "REQUIRED" }] : [];
  }
  context.measured.add(POLICY_MEASURED.policies);
  switch (id) {
    case "not-empty":
      return text === undefined || text === "" ? [{ policyRequirement: "REQUIRED" }] : [];
    case "minimum-length":
    case "maximum-length": {
      const key = id === "minimum-length" ? "minLength" : "maxLength";
      if (!text && refused) context.measured.add(POLICY_MEASURED.lengthAfterRequired);
      else if (text === undefined) return [];
      const fails = !text && refused || (key === "minLength" ? text!.length < length : text!.length > length);
      return fails ? [{ params: { [key]: params[key] as JsonValue }, policyRequirement: key === "minLength" ? "MIN_LENGTH" : "MAX_LENGTH" }] : [];
    }
    case "cannot-contain-characters": {
      return text !== undefined && characters.some((character) => text.includes(character))
        ? [{ params: { forbiddenChars: characters.join(", ") }, policyRequirement: "CANNOT_CONTAIN_CHARACTERS" }] : [];
    }
    case "regexpMatches": {
      const flags = params.flags ?? null;
      if (typeof params.regexp !== "string" || (flags !== null && (typeof flags !== "string" || !/^[gi]?$/.test(flags)))) {
        return unmeasured("idm-policy/unmeasured", `${path} declares regexpMatches with params no probe covered: ${JSON.stringify(params)}`);
      }
      context.measured.add(POLICY_MEASURED.regexpMatches);
      if (!text || matches(path, params.regexp, text, flags ?? "")) return [];
      return [{ regexp: params.regexp, flags, params, policyRequirement: "MATCH_REGEXP" }];
    }
    case "valid-email-address-format": {
      if (text === undefined || text === "") return [];
      const valid = validEmail(text);
      if (valid === undefined) return unmeasured("idm-policy/unmeasured", `${path} holds an address of a shape valid-email-address-format was not measured on`);
      return valid ? [] : [{ policyRequirement: "VALID_EMAIL_ADDRESS_FORMAT" }];
    }
    default: {
      if (!text) return [];
      context.measured.add(POLICY_MEASURED.username);
      if (context.type.name === "alpha_user" && name === "userName") context.measured.add(POLICY_MEASURED.usernameSpelling);
      else if (spellingKnown(context.type.name, name)) context.assumed.add("bravo_user's valid-username ignores spaces and Unicode forms as alpha_user's does");
      const taken = context.write.usernameTaken ? context.write.usernameTaken(name, text) : false;
      if (taken === undefined) return unmeasured("idm-policy/unmeasured", `${path} differs from another record's value only in spaces or Unicode form, and whether valid-username treats those as the same name is unmeasured`);
      return taken ? [{ policyRequirement: "VALID_USERNAME" }] : [];
    }
  }
}

/** Whether a null passes the type check, or a fault where nothing measured it. */
function nullPasses(context: Context, name: string, config: PropertyConfig, path: string): boolean {
  if (Array.isArray(config.type) && config.type.includes("null")) return true;
  const required = context.type.schema.required;
  const listed = Array.isArray(required);
  if (Object.hasOwn(config, "default") && config.default === null && !listed) {
    if (config.type !== "string") {
      return unmeasured("idm-policy/valid-type", `${path} declares default: null and the schema has no required array. A null ` +
        "default is measured accepted only with a required array, and an undefaulted null with none is a VALID_TYPE refusal " +
        "(docs/api/10-managed-objects.md); which applies here is unmeasured for a non-string type");
    }
    context.measured.add(POLICY_MEASURED.nullDefaultNoRequired);
    return (context.write.applied ?? []).includes(name);
  }
  return listed && !required.includes(name);
}

/** Every requirement a present value fails, in AIC's order. */
function failures(context: Context, name: string, config: PropertyConfig, value: JsonValue): Requirement[] {
  const { type, write, measured, assumed } = context;
  const path = `${type.name}.${name}`;
  const failed: Requirement[] = [];
  const kind = relationship(config);
  if (kind) {
    if (unsetRelationship(kind, value)) return [];
    if (kind === "one" && !isDocument(value)) {
      measured.add(POLICY_MEASURED.topLevelType);
      if (typeof value !== "string" && typeof value !== "number") assumed.add("a boolean or a list on a has-one relationship is refused as a string is");
      return [{ params: { invalidType: jsonType(value), validTypes: ["object"] }, policyRequirement: "VALID_TYPE" }];
    }
    // A has-many null passes policy here; the store refuses it (managed.ts).
    if (value === null) return [];
    const by = relation(type, name)!;
    for (const link of Array.isArray(value) ? value : [value]) {
      const properties = isDocument(link) && isDocument(link._refProperties) ? link._refProperties : undefined;
      for (const wrong of mistyped(by, properties)) {
        const at = `${name}/_refProperties/${wrong}`;
        if (kind === "many") unmeasured("idm-policy/valid-type", `${type.name}.${at} has the wrong type, which was measured on a has-one relationship only`);
        measured.add("a _refProperties value of the wrong type is refused by policy, naming the property inside the link");
        failed.push({ property: at, params: { invalidType: jsonType(properties![wrong] as JsonValue), validTypes: [(by.declared[wrong] as Document).type as string] }, policyRequirement: "VALID_TYPE" });
      }
    }
    if (kind === "one") return failed;
    if (typeof value === "boolean" || isDocument(value)) assumed.add("a boolean or an object on a has-many relationship is refused as a string is");
  }
  const types = typeof config.type === "string" ? [config.type] : Array.isArray(config.type) ? config.type as string[] : [];
  if (types.length === 0) unmeasured("idm-policy/valid-type", `${path} declares no type; what AIC does with a write to an untyped property is unmeasured`);
  const actual = jsonType(value);
  if (value === null) {
    if (write.patchedFrom !== undefined) {
      unmeasured("idm-policy/not-null", `${path} is null after a hook of this PATCH. A PATCH that sends null is a measured 400 refused ` +
        "before policy (docs/api/10-managed-objects.md), so what policy answers here is unmeasured");
    }
    if (Object.hasOwn(config, "default") && config.default !== null) {
      measured.add(POLICY_MEASURED.notNull);
      failed.push({ policyRequirement: "NOT_NULL" });
    }
  }
  const text = typeof value === "string" ? value : undefined;
  if (Object.hasOwn(config, "minLength") && (text !== undefined || value === null)) {
    const length = lengthOf(path, "minLength", config.minLength);
    if (value === null && length === 0) unmeasured("idm-policy/unmeasured", `${path} is null under minLength 0`);
    measured.add(POLICY_MEASURED.schemaKeys);
    if (length > 0 && !text) failed.push({ policyRequirement: "REQUIRED" });
    if ((text ?? "").length < length) failed.push({ params: { minLength: config.minLength as JsonValue }, policyRequirement: "MIN_LENGTH" });
  }
  if (Object.hasOwn(config, "pattern") && value !== null && text !== "") {
    measured.add(POLICY_MEASURED.schemaKeys);
    if (text === undefined) unmeasured("idm-policy/unmeasured", `${path} declares a pattern and the write sends ${actual}`);
    const regexp = config.pattern as string;
    if (!matches(path, regexp, text!)) failed.push({ flags: null, params: { regexp }, policyRequirement: "MATCH_REGEXP", regexp });
  }
  if (Object.hasOwn(config, "enum") && value !== null) {
    measured.add(POLICY_MEASURED.schemaKeys);
    if (failed.length > 0) assumed.add("an enum refusal follows the property's minLength and pattern refusals");
    if (enumFails(path, config.enum, value)) failed.push({ params: { enumValues: structuredClone(config.enum) as JsonValue }, policyRequirement: "VALID_ENUM_VALUE" });
  }
  if (Array.isArray(value) && isDocument(config.items) && Object.hasOwn(config.items, "enum")) {
    const { enum: allowed } = config.items;
    measured.add(POLICY_MEASURED.schemaKeys);
    if (value.includes(null)) unmeasured("idm-policy/unmeasured", `${path} holds a null item under items.enum`);
    if (value.map((item) => enumFails(`${path} items`, allowed, item)).includes(true)) {
      failed.push({ params: { enumValues: structuredClone(allowed) as JsonValue }, policyRequirement: "VALID_ENUM_VALUE" });
    }
  }
  if (value === null) {
    if (nullPasses(context, name, config, path)) {
      if (config.default === null && Array.isArray(type.schema.required)) measured.add(POLICY_MEASURED.nullDefault);
      else if (failed.length === 0) measured.add(POLICY_MEASURED.nullAccepted);
    } else {
      measured.add(POLICY_MEASURED.nullRefused);
      failed.push({ params: { invalidType: "null", validTypes: types }, policyRequirement: "VALID_TYPE" });
    }
  } else if (!types.includes(actual)) {
    for (const declared of types) if (declared !== "null" && !MEASURED_TYPES.has(declared)) unmeasured("idm-policy/valid-type", `${path} is declared ${declared} and the write sends ${actual}`);
    measured.add(POLICY_MEASURED.topLevelType);
    failed.push({ params: { invalidType: actual, validTypes: types }, policyRequirement: "VALID_TYPE" });
  }
  if (Array.isArray(config.policies)) for (const policy of config.policies) {
    failed.push(...explicitPolicy(context, name, path, policy, value, failed.some((one) => one.policyRequirement === "REQUIRED")));
  }
  if (failed.length === 0 && ((actual === "object" && isDocument(config.properties)) || (actual === "array" && isDocument(config.items)))) {
    measured.add(POLICY_MEASURED.nestedUnchecked);
  }
  return failed;
}

/** The requirement an absent property fails, if any. */
function absent(context: Context, name: string, config: PropertyConfig): Requirement[] {
  const { type, write, measured } = context;
  const path = `${type.name}.${name}`;
  const required = Array.isArray(type.schema.required) && type.schema.required.includes(name);
  const defaulted = Object.hasOwn(config, "default");
  if (write.patchedFrom !== undefined) {
    for (const policy of Array.isArray(config.policies) ? config.policies : []) declared(path, policy);
    if (required || defaulted) {
      measured.add(POLICY_MEASURED.removeRequired);
      return [{ policyRequirement: "REQUIRED" }];
    }
    measured.add(POLICY_MEASURED.optionalRemove);
    return [];
  }
  if (!required) return [];
  if (write.kept?.includes(name)) unmeasured("idm-policy/required", `${path} is required, and the PUT omits it while AIC keeps its stored value; whether policy still refuses it is unmeasured`);
  if (defaulted && !write.creating) {
    measured.add(POLICY_MEASURED.requiredDefaultPut);
    return [];
  }
  measured.add(POLICY_MEASURED.required);
  return [{ policyRequirement: "REQUIRED" }];
}

/** What `failures` finds for one value outside a write, as AM asks IDM while a journey collects it. */
export type ValueVerdict =
  | { readonly kind: "judged"; readonly failed: readonly Requirement[]; readonly measured: readonly string[]; readonly assumed: readonly string[] }
  | { readonly kind: "fault"; readonly reason: string };

export function judgeValue(type: ManagedType, name: string, value: string | null, usernameTaken: UsernameTaken): ValueVerdict {
  const context: Context = { type, write: { creating: true, usernameTaken }, measured: new Set(), assumed: new Set() };
  try {
    const failed = failures(context, name, type.schema.properties[name] ?? {}, value);
    return { kind: "judged", failed, measured: [...context.measured], assumed: [...context.assumed] };
  } catch (error) {
    if (error instanceof Unmeasured) return { kind: "fault", reason: error.message };
    throw error;
  }
}

/** The requirement each listed policy names in a property's policy document. */
const LISTED_REQUIREMENT: Readonly<Record<string, string>> = {
  "not-empty": "REQUIRED",
  "minimum-length": "MIN_LENGTH",
  "maximum-length": "MAX_LENGTH",
  "cannot-contain-characters": "CANNOT_CONTAIN_CHARACTERS",
  "valid-email-address-format": "VALID_EMAIL_ADDRESS_FORMAT",
  "valid-username": "VALID_USERNAME",
};

/**
 * The policy document of a string property, as AM sends it with a validated callback: `required` for a name in
 * `schema.required`, `not-empty` and `minimum-length` for a `minLength`, `valid-type`, then `policies` as listed
 * (docs/api/25-journey-runtime.md, "Validated Username"). A string is what it was not measured for.
 */
export function policyDocument(type: ManagedType, name: string): Document | string {
  const config = type.schema.properties[name] ?? {};
  const path = `${type.name}.${name}`;
  if (config.type !== "string") return `${path} is not declared a string`;
  for (const key of ["pattern", "enum", "default"]) if (Object.hasOwn(config, key)) return `${path} declares ${key}`;
  const policies: Document[] = [];
  if (Array.isArray(type.schema.required) && type.schema.required.includes(name)) policies.push({ policyRequirements: ["REQUIRED"], policyId: "required" });
  if (Object.hasOwn(config, "minLength")) {
    const { minLength } = config;
    if (typeof minLength !== "number" || minLength < 1) return `${path} declares minLength ${JSON.stringify(minLength)}`;
    policies.push({ policyRequirements: ["REQUIRED"], policyId: "not-empty" }, { policyRequirements: ["MIN_LENGTH"], policyId: "minimum-length", params: { minLength } });
  }
  policies.push({ policyRequirements: ["VALID_TYPE"], policyId: "valid-type", params: { types: ["string"] } });
  for (const listed of Array.isArray(config.policies) ? config.policies as JsonValue[] : []) {
    const requirement = isDocument(listed) && typeof listed.policyId === "string" && Object.hasOwn(LISTED_REQUIREMENT, listed.policyId) ? LISTED_REQUIREMENT[listed.policyId] : undefined;
    if (!isDocument(listed) || requirement === undefined) return `${path} lists the policy ${JSON.stringify(listed)}`;
    try { declared(path, listed); }
    catch (error) { if (error instanceof Unmeasured) return error.message; throw error; }
    policies.push({ ...structuredClone(listed), policyRequirements: [requirement] });
  }
  return {
    policyRequirements: [...new Set(policies.flatMap((policy) => policy.policyRequirements as string[]))],
    fallbackPolicies: null,
    name,
    policies,
    conditionalPolicies: null,
  };
}

export function implicitPolicy(type: ManagedType, object: Document, write: PolicyWrite): ImplicitPolicyVerdict {
  const measured = new Set<string>(), assumed = new Set<string>();
  const context: Context = { type, write, measured, assumed };
  const failed: FailedRequirement[] = [];
  try {
    const { names, byHook } = written(type, object, write);
    for (const property of names) {
      const config = type.schema.properties[property] ?? {};
      const requirements = Object.hasOwn(object, property) ? failures(context, property, config, object[property] as JsonValue) : absent(context, property, config);
      if (requirements.length > 0 && byHook.has(property)) {
        unmeasured("idm-policy/unmeasured", `${type.name}.${property} fails policy after a hook of this PATCH changed it, and whether AIC checks a property the PATCH did not name is unmeasured`);
      }
      failed.push(...requirements.map((requirement): FailedRequirement => ({ policyRequirements: [requirement], property })));
    }
  } catch (error) {
    if (error instanceof Unmeasured) return { kind: "fault", id: error.id, reason: error.message };
    throw error;
  }
  if (failed.length > 0) return { kind: "refuse", failed, measured: [...measured], assumed: [...assumed] };
  return { kind: "pass", measured: [...measured], assumed: [...assumed] };
}
