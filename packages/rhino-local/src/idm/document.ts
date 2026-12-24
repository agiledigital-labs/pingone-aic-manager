/** JSON pointer projection and CREST patch operations, shared by REST and host calls. */
import type { JsonValue } from "../protocol.ts";
import { IdmError, invalidInput, missing } from "./errors.ts";
import { fieldValue, pointerParts } from "./filter.ts";
import type { Evidence } from "./provenance.ts";
import type { Document } from "./types.ts";

export function own<T extends object, K extends keyof T>(value: T | undefined, key: K): T[K] | undefined {
  return value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
}

export function setOwn(object: Document, key: string, value: JsonValue): void {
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
export function refuseNullPatch(operations: JsonValue | undefined, evidence: Evidence): void {
  if (!Array.isArray(operations)) return;
  for (const op of operations) {
    if (!isDocument(op) || (op.value !== null && op.value !== undefined)) continue;
    if (op.operation !== "replace" && op.operation !== "add") continue;
    // An absent `value` (or an undefined one, from a host object) is the same null: the AM lane
    // refuses it at the same point (runtime.cjs openidm.patch). Inferred, not measured (astra-r1 P2-3).
    if (op.value === undefined) evidence.assumed("a PATCH operation with no value is a null value to the patch parser");
    evidence.measured("PATCH replace or add with null is refused 400 as an invalid JSON patch, before policy", "docs/api/10-managed-objects.md");
    throw new IdmError(400, "The request could not be processed because the provided content is not a valid JSON patch.");
  }
}

export function applyPatch(object: Document, operations: JsonValue | undefined, evidence: Evidence): Document {
  if (!Array.isArray(operations)) throw invalidInput("Expecting a list of patch operations");
  const result = structuredClone(object);
  for (const raw of operations) {
    const op = document(raw);
    if (!["add", "replace", "remove"].includes(String(op.operation))) {
      missing(evidence, `patch operation ${String(op.operation)}`);
    }
    if (typeof op.field !== "string" || !op.field.startsWith("/") || op.field === "/") {
      throw invalidInput("Patch field must be a non-empty JSON pointer");
    }
    const parts = pointerParts(op.field);
    if (parts.some((part) => ["__proto__", "constructor", "prototype"].includes(part))) {
      evidence.assumed("prototype-named pointer segments are ordinary own data fields");
    }
    if (parts[0] === "_id" || parts[0] === "_rev") missing(evidence, "patching managed identity fields");
    let parent: Document | JsonValue[] = result;
    for (const part of parts.slice(0, -1)) {
      const next: JsonValue | undefined = Object.hasOwn(parent, part) ? (parent as Document)[part] : undefined;
      if (!isDocument(next) && !Array.isArray(next)) throw invalidInput(`Patch parent does not exist: ${op.field}`);
      parent = next;
    }
    const key = parts.at(-1);
    if (key === undefined) throw invalidInput("Invalid patch field");
    evidence.assumed("patch add/replace/remove use JSON pointer mutation semantics");
    if (Array.isArray(parent)) {
      const index = key === "-" && op.operation === "add" ? parent.length : Number(key);
      const max = op.operation === "add" ? parent.length : parent.length - 1;
      if (!Number.isInteger(index) || index < 0 || index > max) throw invalidInput("Patch array index out of bounds");
      if (op.operation === "remove") parent.splice(index, 1);
      else if (op.value === undefined) throw invalidInput("Patch value is required");
      else if (op.operation === "add") parent.splice(index, 0, structuredClone(op.value));
      else parent[index] = structuredClone(op.value);
    } else if (op.operation === "remove") {
      delete parent[key];
    } else {
      if (op.value === undefined) throw invalidInput("Patch value is required");
      Object.defineProperty(parent, key, { value: structuredClone(op.value), writable: true, enumerable: true, configurable: true });
    }
  }
  return result;
}
