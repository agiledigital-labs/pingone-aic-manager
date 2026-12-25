/**
 * What a managed record shows to each caller, and which properties a write leaves alone.
 *
 * Measured 2026-12-24 on two throwaway types whose schema carried every flag an exported
 * `alpha_user` does (docs/api/10-managed-objects.md, "What each schema key does"):
 *
 * - `scope: "private"` is hidden from REST and from a journey's `openidm`, even when named in
 *   `_fields`; an IDM script sees it.
 * - `isVirtual` and relationship properties are left out of a default read unless
 *   `returnByDefault: true`; naming one returns it. An unset relationship reads `null` (has-one)
 *   or `[]` (has-many) wherever it is returned.
 * - `returnByDefault: false` on an ordinary property changes nothing.
 * - An unset ordinary property is omitted on a generic type, even when named. On `alpha_user` it is
 *   `null` or `[]` (measured 2026-08-18).
 *
 * No relationship is ever stored here: a write carrying one is refused (`capabilities.ts`).
 */
import type { JsonValue } from "../protocol.ts";
import { isDocument, project, setOwn } from "./document.ts";
import { missing } from "./errors.ts";
import { pointerParts } from "./filter.ts";
import type { Evidence } from "./provenance.ts";
import type { Document, ManagedType, PropertyConfig } from "./types.ts";

const SOURCE = "docs/api/10-managed-objects.md (What each schema key does, 2026-12-24)";

/** Who is asking: REST, an IDM script, or a journey's `openidm` binding. */
export type Lane = "rest" | "script" | "journey";

/** A relationship property's cardinality, or undefined for any other property. */
export function relationship(config: PropertyConfig | undefined): "one" | "many" | undefined {
  if (config?.type === "relationship") return "one";
  return config?.type === "array" && isDocument(config.items) && config.items.type === "relationship" ? "many" : undefined;
}
export const isPrivate = (config: PropertyConfig | undefined): boolean => config?.scope === "private";
export const isVirtual = (config: PropertyConfig | undefined): boolean => config?.isVirtual === true;

const names = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((name) => typeof name === "string" && name !== "");

export const COMPUTED_SHAPE = "only a virtual array was measured, whose queryConfig names one relationship of the type in referencedRelationshipFields, and holds nothing else, flattenProperties: true, or referencedObjectFields with flattenProperties; or names two, at least one the type has, with referencedObjectFields alone";

/**
 * Whether AIC computes the property from relationships, so what a write sends for it is dropped: the shapes measured,
 * each whole, since how the keys combine is not known. `alpha_user.effectiveAssignments` names one relationship the
 * type has and one it lacks. A value sent for a property naming none that exists was stored, which is left a fault.
 */
export function computed(type: ManagedType, config: PropertyConfig | undefined): boolean {
  if (config === undefined || config.type !== "array" || !isVirtual(config) || !isDocument(config.queryConfig)) return false;
  const { referencedRelationshipFields: from, referencedObjectFields: picked, flattenProperties: flat, ...other } = config.queryConfig;
  if (Object.keys(other).length > 0 || !names(from) || picked !== undefined && !names(picked) || flat !== undefined && typeof flat !== "boolean") return false;
  const lacking = from.filter((name) => !Object.hasOwn(type.schema.properties, name));
  const real = from.filter((name) => Object.hasOwn(type.schema.properties, name) && relationship(type.schema.properties[name]) !== undefined);
  if (real.length === 0 || real.length + lacking.length !== from.length) return false;
  // `alpha_user.effectiveAssignments` and a probe's copy of it: two names, the fields picked, and no flattenProperties.
  if (picked !== undefined && flat === undefined) return from.length === 2 && from[0] !== from[1];
  return from.length === 1 && lacking.length === 0 && (flat !== false || picked !== undefined);
}

/** Whether a PUT, or any value but `["x"]`, was sent for a property of this computed shape. */
export function computedWritesMeasured(type: ManagedType, config: PropertyConfig): boolean {
  const { referencedRelationshipFields: from, referencedObjectFields: picked, flattenProperties: flat } = config.queryConfig as Document;
  return (from as string[]).every((name) => Object.hasOwn(type.schema.properties, name)) && (flat === undefined || flat === true && picked !== undefined);
}

/** The empty value a relationship reads as, and may be written as. */
export function unsetRelationship(kind: "one" | "many", value: JsonValue | undefined): boolean {
  return kind === "one" ? value === null : Array.isArray(value) && value.length === 0;
}

/** Whether a whole-record PUT that omits the property leaves it as it was. An IDM script, which sees private values, drops them. */
export const keptByPut = (config: PropertyConfig | undefined, lane: Lane): boolean => isVirtual(config) || isPrivate(config) && lane !== "script";

const head = (selector: string): string => pointerParts(selector)[0] ?? "";

/** Properties AIC adds to a type outside its schema, which the emulator does not maintain. */
function platformProperties(type: ManagedType): string[] {
  const names: string[] = [];
  for (const [key, fallback] of [["meta", "_meta"], ["notifications", "_notifications"]] as const) {
    const declaration = Object.hasOwn(type, key) ? type[key] : undefined;
    if (isDocument(declaration)) names.push(typeof declaration.property === "string" ? declaration.property : fallback);
  }
  return names;
}

export type View = {
  readonly lane: Lane;
  /** `alpha_user`-like storage, where an unset property reads `null` or `[]` instead of being omitted. */
  readonly wide: boolean;
  /** The response of a PATCH that changed something, which without `_fields` leaves an unset has-one relationship out. */
  readonly changedByPatch?: boolean;
};

export function view(type: ManagedType, record: Document, selectors: readonly string[], options: View, evidence: Evidence): Document {
  const { lane, wide } = options;
  const properties = Object.entries(type.schema.properties);
  const source = structuredClone(record);
  const everything = selectors.length === 0 || selectors.includes("*");
  const named: string[] = [];
  for (const selector of selectors) {
    if (selector === "*") continue;
    if (selector === "*_ref" || selector === "/*_ref") {
      evidence.measured("_fields *_ref selects every relationship property", SOURCE);
      named.push(...properties.filter(([, config]) => relationship(config)).map(([name]) => name));
      if (platformProperties(type).length > 0) platform(type, selector, evidence);
    } else named.push(selector);
  }
  const heads = new Set(named.map(head));
  for (const name of platformProperties(type)) if (heads.has(name) && !Object.hasOwn(type.schema.properties, name)) platform(type, name, evidence);

  const hidden = new Set<string>();
  const byName = new Set<string>();
  for (const [name, config] of properties) {
    const kind = relationship(config);
    if (isPrivate(config) && lane !== "script") {
      hidden.add(name);
      delete source[name];
      evidence.measured("a scope: private property is hidden from REST and from a journey, even when named in _fields", SOURCE);
      continue;
    }
    if ((kind || isVirtual(config)) && config.returnByDefault !== true) byName.add(name);
    const returned = heads.has(name) || (everything && !byName.has(name));
    if (!returned) continue;
    // Whether or not the record holds a value, so that the answer does not turn on what a hook left.
    if (Object.hasOwn(config, "queryConfig") && !computed(type, config))
      missing(evidence, `property behavior queryConfig: ${type.name}/${name}: ${COMPUTED_SHAPE}`);
    if (Object.hasOwn(source, name)) continue;
    if (kind) {
      if (kind === "one" && options.changedByPatch && selectors.length === 0) {
        evidence.measured("the response of a PATCH that changed something, without _fields, omits an unset has-one relationship", SOURCE);
        continue;
      }
      evidence.measured("an unset relationship reads null (has-one) or [] (has-many) where it is returned", SOURCE);
      setOwn(source, name, kind === "one" ? null : []);
    } else if (isVirtual(config) || heads.has(name)) {
      if (computed(type, config)) {
        // No relationship can be stored here for it to be computed from.
        evidence.measured("a virtual property computed from relationships reads [] when the record has none", SOURCE);
        setOwn(source, name, []);
      } else if (wide && isVirtual(config)) setOwn(source, name, config.type === "array" ? [] : null);
    }
  }

  const result = everything ? structuredClone(source) : {};
  if (everything) for (const name of byName) {
    if (Object.hasOwn(result, name)) evidence.measured("a default read omits virtual and relationship properties without returnByDefault: true", SOURCE);
    delete result[name];
  }
  const visible = named.filter((selector) => {
    const name = head(selector);
    if (hidden.has(name)) return false;
    const config = Object.hasOwn(type.schema.properties, name) ? type.schema.properties[name] : undefined;
    return !(relationship(config) && pointerParts(selector).length > 1);
  });
  // `rel/child` on an unset relationship reads as the bare name does.
  visible.push(...named.filter((selector) => {
    const name = head(selector);
    return !hidden.has(name) && !visible.includes(selector) && !visible.includes(name);
  }).map(head));
  if (!everything || visible.length > 0) {
    if (everything) evidence.assumed("_fields naming * and properties returns the default read plus those properties");
    // `project` reads an empty selector list as everything, which every name being hidden must not become.
    const picked = visible.length > 0 ? project(source, visible, evidence, !wide) :
      Object.fromEntries(["_id", "_rev"].filter((key) => source[key] !== undefined).map((key) => [key, source[key] as JsonValue]));
    for (const [key, value] of Object.entries(picked)) setOwn(result, key, value);
  }
  return result;
}

function platform(type: ManagedType, selector: string, evidence: Evidence): never {
  return missing(evidence, `reading ${type.name} ${selector}: AIC keeps ${platformProperties(type).join(" and ")} on this type ` +
    "itself, and the emulator does not", "idm-platform-property/read");
}
