/** JSON pointer projection and CREST patch operations, shared by REST and host calls. */
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "../protocol.ts";
import { IdmError, invalidInput, missing } from "./errors.ts";
import { fieldValue, pointerParts } from "./filter.ts";
import type { Evidence } from "./provenance.ts";
import type { Document } from "./types.ts";

export function own<T extends object, K extends keyof T>(value: T | undefined, key: K): T[K] | undefined {
  return value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
}

export function setOwn(object: Document | JsonValue[], key: string, value: JsonValue): void {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
}

export function isDocument(value: unknown): value is Document {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function document(value: JsonValue | undefined): Document {
  if (!isDocument(value)) throw invalidInput("Expecting JSON object content");
  return structuredClone(value);
}

/** Copy own JSON members without invoking legacy prototype setters. */
export function replaceDocument(target: Document, source: Document): void {
  for (const key of Object.keys(target)) delete target[key];
  for (const [key, value] of Object.entries(source)) {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  }
}

export function fields(value: JsonValue | undefined): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return value.split(",");
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.flatMap((entry) => (entry as string).split(","));
  }
  throw invalidInput("Invalid _fields parameter");
}

/** `omitUnset`: a selected property the record lacks is left out, as on a generic type, not read as null. */
export function project(object: Document, selectors: readonly string[], evidence: Evidence, omitUnset = false): Document {
  if (selectors.length === 0 || selectors.includes("*")) return structuredClone(object);
  evidence.measured(omitUnset ? "field projection preserves _id/_rev and omits an unset property of a generic type" :
    "field projection preserves _id/_rev and materializes selected nulls", "docs/api/10-managed-objects.md");
  const result: Document = {};
  if (object._id !== undefined) result._id = object._id;
  if (object._rev !== undefined) result._rev = object._rev;
  for (const selector of selectors) {
    if (selector.startsWith(" ")) continue;
    const parts = pointerParts(selector);
    if (parts.some((part) => ["__proto__", "constructor", "prototype"].includes(part))) {
      evidence.assumed("prototype-named pointer segments are ordinary own data fields");
    }
    if (parts.includes("*")) missing(evidence, "nested wildcard field projection");
    if (parts.length > 1) evidence.assumed("nested field projection on ordinary JSON objects");
    if (omitUnset && fieldValue(object, selector) === undefined) continue;
    let target = result;
    for (let i = 0; i < parts.length; i++) {
      const key = parts[i];
      if (key === undefined) continue;
      if (i === parts.length - 1) Object.defineProperty(target, key, {
        value: structuredClone(fieldValue(object, selector) ?? null), writable: true, enumerable: true, configurable: true,
      });
      else {
        if (!Object.hasOwn(target, key) || !isDocument(target[key])) Object.defineProperty(target, key, {
          value: {}, writable: true, enumerable: true, configurable: true,
        });
        target = target[key] as Document;
      }
    }
  }
  return result;
}

const PATCH_SOURCE = "docs/api/10-managed-objects.md (PATCH array operations)";
const PATCH_NAMES = ["add", "replace", "remove", "increment", "move", "copy", "transform", "test"];
const INVALID_PATCH = "The request could not be processed because the provided content is not a valid JSON patch.";

/**
 * AIC refuses a PATCH whose `replace` or `add` carries `value: null` as `400`, before policy and
 * whatever the property (docs/api/10-managed-objects.md). An operation with no `value` key is treated
 * the same way, as the AM lane treats it.
 * Checked over every operation before any is applied, as a parse-time refusal would be, and called
 * by the managed dispatcher before the record lookup, the revision check, read hooks and the
 * capability gate: CREST parses a request body before routing it (structural over REST, assumed for
 * an IDM script's call). So the refusal also answers for an absent record, a stale revision, and a
 * type the capability gate faults, which is where the measured has-one relationship case lives.
 */
export function refuseInvalidPatch(operations: JsonValue | undefined, evidence: Evidence, script: boolean): void {
  if (!Array.isArray(operations)) return;
  for (const op of operations) {
    if (!isDocument(op)) continue;
    // The other names of RFC 6902 and CREST, and another case, may be refused in words of their own.
    if (typeof op.operation === "string" && !PATCH_NAMES.includes(op.operation.toLowerCase())) {
      if (!script) evidence.assumed("a PATCH operation of an unknown name is refused over REST as it is from a script");
      else evidence.measured("a PATCH operation of an unknown name is refused 400 as an invalid JSON patch, whose cause names it", "docs/api/24-idm-script-runtime.md (The cause of e.javaException, 2026-12-29)");
      const type = "java.lang.IllegalArgumentException", message = `Invalid patch operation type ${op.operation}`;
      throw new IdmError(400, INVALID_PATCH).causedBy({ class: type, message, text: `${type}: ${message}`, cause: null });
    }
    if (op.operation === "increment" && typeof op.value !== "number") {
      evidence.measured("PATCH increment by no value, or by one that is not a number, is refused 400 as an invalid JSON patch", PATCH_SOURCE);
      throw new IdmError(400, INVALID_PATCH);
    }
    if (op.value !== null && op.value !== undefined) continue;
    if (op.operation !== "replace" && op.operation !== "add") continue;
    // An absent `value` (or an undefined one, from a host object) is the same null: the AM lane
    // refuses it at the same point (runtime.cjs openidm.patch). Inferred, not measured (astra-r1 P2-3).
    if (op.value === undefined) evidence.assumed("a PATCH operation with no value is a null value to the patch parser");
    evidence.measured("PATCH replace or add with null is refused 400 as an invalid JSON patch, before policy", "docs/api/10-managed-objects.md");
    throw new IdmError(400, INVALID_PATCH);
  }
}

export function applyPatch(object: Document, operations: JsonValue | undefined, evidence: Evidence): Document {
  if (!Array.isArray(operations)) throw invalidInput("Expecting a list of patch operations");
  const result = structuredClone(object);
  for (const raw of operations) {
    const op = document(raw);
    if (!["add", "replace", "remove", "increment"].includes(String(op.operation))) {
      missing(evidence, `patch operation ${String(op.operation)}`);
    }
    if (typeof op.field !== "string" || op.field === "" || op.field === "/") {
      throw invalidInput("Patch field must be a non-empty JSON pointer");
    }
    if (!op.field.startsWith("/")) evidence.measured("a PATCH field without its leading / is the same field", "docs/api/10-managed-objects.md (Relationships, 2026-12-27)");
    const parts = pointerParts(op.field);
    if (parts.some((part) => ["__proto__", "constructor", "prototype"].includes(part))) {
      evidence.assumed("prototype-named pointer segments are ordinary own data fields");
    }
    if (parts[0] === "_id" || parts[0] === "_rev") missing(evidence, "patching managed identity fields");
    const operation = op.operation as "add" | "replace" | "remove" | "increment";
    const removing = operation === "remove";
    let parent: Document | JsonValue[] | undefined = result;
    for (const [depth, part] of parts.slice(0, -1).entries()) {
      const next: JsonValue | undefined = Object.hasOwn(parent, part) ? (parent as Document)[part] : undefined;
      if (isDocument(next) || Array.isArray(next)) {
        parent = next;
        continue;
      }
      if (Array.isArray(parent) && /^\d+$/.test(part) && operation !== "increment" && next !== null && !(removing && next !== undefined)) {
        evidence.measured("a PATCH add or replace below a list item that is not there, or is not an object, is a 500; a remove below one that is not there does nothing", PATCH_SOURCE);
        if (operation === "add" && next !== undefined) evidence.assumed("a PATCH add below a list item that is not an object answers as the measured replace does");
        if (!removing) throw new IdmError(500, "", undefined, "");
        parent = undefined;
        break;
      }
      if (Array.isArray(parent) || next !== undefined && next !== null) missing(evidence, `PATCH ${operation} below something that is not an object or a list: ${op.field}`);
      if (next === null) evidence.assumed("a PATCH below a null does what it does below an absent property");
      evidence.measured("a PATCH below an absent property creates it (an object, or a list for /-), and a remove there does nothing", PATCH_SOURCE);
      if (removing) {
        parent = undefined;
        break;
      }
      if (operation === "increment") evidence.assumed("a PATCH increment below an absent property creates it as add does");
      const made: Document | JsonValue[] = depth === parts.length - 2 && parts.at(-1) === "-" ? [] : {};
      setOwn(parent, part, made);
      parent = made;
    }
    if (parent === undefined) continue;
    const key = parts.at(-1);
    if (key === undefined) throw invalidInput("Invalid patch field");
    if (!removing && op.value === undefined) throw invalidInput("Patch value is required");
    const value = structuredClone(op.value) as JsonValue;
    if (operation === "increment") {
      const current = !Array.isArray(parent) && Object.hasOwn(parent, key) ? (parent as Document)[key] : undefined;
      if (Array.isArray(parent) || current === null || Array.isArray(current)) missing(evidence, `PATCH increment of a list, a list item or a null: ${op.field}`);
      evidence.measured("a PATCH increment adds to a number, sets one that is absent, and refuses anything else", PATCH_SOURCE);
      if (current !== undefined && typeof current !== "number") throw new IdmError(400, `The field '${op.field}' is not a number`, undefined, undefined, true);
      setOwn(parent, key, (current ?? 0) + (value as number));
    } else if (Array.isArray(parent)) {
      if (/^\d+$/.test(key)) {
        evidence.measured("a PATCH naming a list item by its position is refused", PATCH_SOURCE);
        throw new IdmError(400, `Position-based operation is not allowed: ${op.field}`);
      }
      if (key !== "-" || removing) missing(evidence, `PATCH ${operation} on a list at ${op.field}`);
      evidence.measured("a PATCH add or replace at /- appends to a list", PATCH_SOURCE);
      parent.push(value);
    } else if (removing) {
      const current = Object.hasOwn(parent, key) ? parent[key] : undefined;
      if (op.value === undefined || op.value === null) {
        if (op.value === null) evidence.assumed("a PATCH remove whose value is null removes the property, as one without a value does");
        delete parent[key];
      } else if (Array.isArray(current)) {
        evidence.measured("a PATCH remove with a value takes every equal item out of a list", PATCH_SOURCE);
        setOwn(parent, key, current.filter((item) => !isDeepStrictEqual(item, op.value)));
      } else if (current !== undefined) {
        if (typeof current === "string") evidence.measured("a PATCH remove with a value removes a string only if it is that value", PATCH_SOURCE);
        else evidence.assumed("a PATCH remove with a value removes a value that is not a string or a list only if it is equal");
        if (isDeepStrictEqual(current, op.value)) delete parent[key];
      }
    } else setOwn(parent, key, value);
  }
  return result;
}

/** JSON as AIC writes it into a message: `{ "x": 1 }`. */
export function spaced(value: JsonValue): string {
  if (Array.isArray(value)) return value.length === 0 ? "[ ]" : `[ ${value.map(spaced).join(", ")} ]`;
  if (!isDocument(value)) return JSON.stringify(value);
  const entries = Object.entries(value).map(([name, one]) => `${JSON.stringify(name)}: ${spaced(one as JsonValue)}`);
  return entries.length === 0 ? "{ }" : `{ ${entries.join(", ")} }`;
}
