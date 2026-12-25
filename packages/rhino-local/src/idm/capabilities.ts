/**
 * Schema behaviour the store does not execute, refused when a value reaches it (E17).
 *
 * A schema is accepted as the tenant exports it. What an exported type declares and a test never
 * touches costs nothing; a write that carries a value into a property whose behaviour is not
 * modelled is the fault, naming that property.
 */
import type { JsonValue } from "../protocol.ts";
import { isDocument } from "./document.ts";
import { missing } from "./errors.ts";
import type { Evidence } from "./provenance.ts";
import type { Document, ManagedType, PropertyConfig } from "./types.ts";
import { COMPUTED_SHAPE, computed, computedWritesMeasured, relationship, unsetRelationship } from "./visibility.ts";

/** Keys measured to change neither a write nor a read (docs/api/10-managed-objects.md, 2026-12-24). */
const METADATA = new Set(["title", "description", "order", "options", "iconClass", "searchable", "viewable", "userEditable",
  "isPersonal", "usageDescription", "isProtected", "nullable", "format", "label", "id", "propName"]);
/** Keys the policy, projection, default and hook code reads. */
const MODELLED = new Set(["type", "properties", "items", "default", "required", "enum", "policies", "minLength", "pattern",
  "onValidate", "onStore", "onRetrieve", "scope", "isVirtual", "returnByDefault", "queryConfig"]);
/** Relationship upkeep: nothing to do while no relationship is stored. `deleteQueryConfig` sits on ordinary properties too. */
const RELATIONSHIP = new Set(["resourceCollection", "reverseRelationship", "reversePropertyName", "validate",
  "notifyRelationships", "notifySelf", "notify", "deleteQueryConfig", "relationshipGrantTemporalConstraintsEnforced"]);
/** Root keys that describe the type to the console. */
const ROOT = new Set(["$schema", "id", "icon", "mat-icon", "type", "title", "description", "order", "viewable", "properties", "required"]);
function flags(config: Record<string, unknown>, path: string, nested: boolean, evidence: Evidence, value: JsonValue): void {
  for (const [key, setting] of Object.entries(config)) {
    if (key === "encryption" && value === null) {
      evidence.measured("a null written to an encrypted property is stored and read as null", "docs/api/10-managed-objects.md");
      continue;
    }
    if (METADATA.has(key)) {
      if (key === "searchable") evidence.measured("searchable is UI/schema metadata, not a repository index", "docs/api/10-managed-objects.md");
      continue;
    }
    if (RELATIONSHIP.has(key)) {
      if (key !== "deleteQueryConfig" || setting !== false) evidence.assumed(`${key} does nothing to a record with no relationships`);
      continue;
    }
    // A role's `isConditional` and `isTemporalConstraint` properties land here, with `encryption` and `secureHash`.
    const known = MODELLED.has(key) &&
      !(key === "scope" && setting !== "private" && setting !== "public") &&
      !((key === "isVirtual" || key === "returnByDefault") && typeof setting !== "boolean");
    if (nested && key === "queryConfig") missing(evidence, `property behavior queryConfig: ${path}: it was measured on a top-level property only`);
    if (nested && key === "scope" && setting === "private") evidence.assumed("a private scope below the top level hides nothing from a journey either (REST and IDM scripts return it)");
    if (!known) missing(evidence, `property behavior ${key}: ${path}`);
  }
}

function walk(config: Record<string, unknown>, value: JsonValue | undefined, path: string, depth: number, evidence: Evidence): void {
  if (value === undefined || value === null && config.type === "relationship") return;
  if (config.type === "relationship") missing(evidence, `managed relationship: ${path}`, "idm-relationship/write");
  flags(config, path, depth > 1, evidence, value);
  if (isDocument(config.properties) && isDocument(value)) for (const [name, child] of Object.entries(config.properties)) {
    if (isDocument(child) && Object.hasOwn(value, name)) walk(child, value[name], `${path}/${name}`, depth + 1, evidence);
  }
  if (isDocument(config.items) && Array.isArray(value)) for (const item of value) walk(config.items, item, `${path}[]`, depth + 1, evidence);
}

/** Refuses a relationship, or a list of them, that declares what no probe did, whatever is sent for it. */
export function checkRelationship(config: PropertyConfig, path: string, evidence: Evidence): void {
  for (const [part, at] of [[config, path], ...(isDocument(config.items) ? [[config.items, `${path}[]`]] : [])] as [Document, string][]) {
    // Not null: an encrypted or a hashed relationship is not a measured null.
    flags(part, at, false, evidence, []);
    if (Object.hasOwn(part, "policies") && !(Array.isArray(part.policies) && part.policies.length === 0)) missing(evidence, `property behavior policies: ${at}: policies on a relationship were not measured`);
  }
}

/** Refuses the empty value sent for a relationship where the type's `required` leaves AIC's answer unknown. */
export function checkUnset(type: ManagedType, name: string, value: JsonValue, evidence: Evidence): void {
  const path = `${type.name}/${name}`;
  const required = type.schema.required as string[] | undefined;
  if (required?.includes(name)) missing(evidence, `required relationship: ${path}: an empty value sent for a relationship that schema.required names was not measured`);
  if (required === undefined && value === null) missing(evidence, `required relationship: ${path}: a null sent for a relationship of a schema with no required list was not measured`);
}

/** Root keys that nothing measured: a read goes on, a write does not. */
export function checkRead(type: ManagedType, evidence: Evidence): void {
  for (const key of Object.keys(type.schema)) if (!ROOT.has(key)) evidence.assumed(`schema key ${key} of ${type.name} changes nothing about a read`);
}

/** Refuses a write that puts a value where the emulator does not know what AIC does with it. */
export function checkWrite(type: ManagedType, object: Document, names: readonly string[], evidence: Evidence): void {
  for (const key of Object.keys(type.schema)) if (!ROOT.has(key)) missing(evidence, `schema behavior ${key}: ${type.name}`);
  for (const name of names) {
    const config: PropertyConfig | undefined = Object.hasOwn(type.schema.properties, name) ? type.schema.properties[name] : undefined;
    const value = object[name];
    if (!config || value === undefined) continue;
    const path = `${type.name}/${name}`;
    const kind = relationship(config);
    if (Object.hasOwn(config, "queryConfig") && !computed(type, config)) missing(evidence, `property behavior queryConfig: ${path}: ${COMPUTED_SHAPE}`);
    // A wrong-typed relationship value is the policy's VALID_TYPE; an object or a non-empty list is a link.
    if (kind && (unsetRelationship(kind, value) || !isDocument(value) && !Array.isArray(value))) {
      checkRelationship(config, path, evidence);
      if (unsetRelationship(kind, value)) checkUnset(type, name, value, evidence);
      continue;
    }
    if (kind) missing(evidence, `managed relationship: ${path}: the write links records, and the emulator stores no relationships`, "idm-relationship/write");
    if (computed(type, config)) {
      if (computedWritesMeasured(type, config)) evidence.measured("a write drops the value it sends for a property AIC computes (queryConfig)", "docs/api/10-managed-objects.md");
      else evidence.assumed("a write drops whatever it sends for a computed property of a shape only read, or only sent one value on a create");
    }
    walk(config, value, path, 1, evidence);
  }
}
