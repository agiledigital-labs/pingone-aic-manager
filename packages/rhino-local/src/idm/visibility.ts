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
 * A relationship's value is not part of the record: the store attaches it (`relationships.ts`) before `view`.
 */
import type { JsonValue } from "../protocol.ts";
import { isDocument, project, setOwn } from "./document.ts";
import { missing } from "./errors.ts";
import { pointerParts } from "./filter.ts";
import type { Evidence } from "./provenance.ts";
import { computation, relationship, RELATIONSHIPS } from "./relationships.ts";
import type { Document, ManagedType, PropertyConfig } from "./types.ts";

const SOURCE = "docs/api/10-managed-objects.md (What each schema key does, 2026-12-24)";

/** Who is asking: REST, an IDM script, or a journey's `openidm` binding. */
export type Lane = "rest" | "script" | "journey";

export const isPrivate = (config: PropertyConfig | undefined): boolean => config?.scope === "private";
export const isVirtual = (config: PropertyConfig | undefined): boolean => config?.isVirtual === true;

export const COMPUTED_SHAPE = "only a virtual array was measured, whose queryConfig names paths of relationships in referencedRelationshipFields, at least one starting at a relationship of the type, and holds nothing else but referencedObjectFields and flattenProperties";

/** Whether AIC computes the property from relationships, so what a write sends for it is dropped. */
export const computed = (type: ManagedType, config: PropertyConfig | undefined): boolean => computation(type, config) !== undefined;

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
  /** The response of an update, which without `_fields` shows no relationship but those the store attached. */
  readonly attachedOnly?: boolean;
  /** A linked record's default fields, for a selector below a relationship. */
  readonly far?: (record: string, through: string) => Far | undefined;
};
/** `revision`: whether the link is one `config/repo.ds` maps, whose expansion also carries `_refResourceRev`. */
export type Far = { readonly fields: Document; readonly revision: boolean;
  /** Its relationships, and the virtual properties its default read leaves out: what naming one through a link returns was not measured. */
  readonly undecided: ReadonlySet<string> };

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
    } else if (/^\/?\*_ref\//.test(selector)) {
      evidence.measured("_fields *_ref/<field> reads as <relationship>/<field> of every relationship property", RELATIONSHIPS);
      const below = selector.slice(selector.indexOf("*_ref") + 5);
      named.push(...properties.filter(([, config]) => relationship(config)).map(([name]) => name + below));
      if (platformProperties(type).length > 0) platform(type, selector, evidence);
    } else named.push(selector);
  }
  const heads = new Set(named.map(head));
  const starred = named.some((selector) => pointerParts(selector).length === 2 && pointerParts(selector)[1] === "*" && relationship(type.schema.properties[head(selector)]) !== undefined);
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
    if (kind && selectors.length === 0) {
      if (kind === "one" && options.changedByPatch && (source[name] ?? null) === null) {
        evidence.measured("the response of a PATCH that changed something, without _fields, omits an unset has-one relationship", SOURCE);
        delete source[name];
        continue;
      }
      if (options.attachedOnly && !Object.hasOwn(source, name)) {
        evidence.measured("the response of an update that names a relationship leaves the others out", RELATIONSHIPS);
        continue;
      }
    }
    if (kind && Object.hasOwn(source, name)) {
      const children = named.filter((selector) => head(selector) === name).map((selector) => pointerParts(selector).slice(1)).filter((rest) => rest.length > 0);
      if (children.length > 0) source[name] = expanded(name, kind, source[name] as JsonValue, children, starred, options, evidence);
      continue;
    }
    if (Object.hasOwn(source, name)) continue;
    if (kind) {
      evidence.measured("an unset relationship reads null (has-one) or [] (has-many) where it is returned", SOURCE);
      setOwn(source, name, kind === "one" ? null : []);
    } else if (isVirtual(config) || heads.has(name)) {
      if (computed(type, config)) {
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
  // `expanded` has already dealt with what `rel/child` asks for.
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

/** A relationship's value with what its selectors ask of the linked records merged into each reference. */
function expanded(through: string, kind: "one" | "many", value: JsonValue, children: readonly string[][], starred: boolean, options: View, evidence: Evidence): JsonValue {
  const whole = children.some((rest) => rest.length === 1 && rest[0] === "*") || kind === "many" && starred;
  const one = (item: JsonValue): JsonValue => {
    if (!isDocument(item) || typeof item._ref !== "string") return item;
    const far = options.far?.(item._ref, through);
    if (!far) return item;
    const merged: Document = { ...item };
    if (far.revision) merged._refResourceRev = far.fields._rev ?? null;
    // A has-many list answers a named field of its records with their _id and _rev alone.
    const picked = whole ? Object.keys(far.fields) : kind === "one" ? children.filter((rest) => rest.length === 1).map((rest) => rest[0]!) : [];
    for (const name of picked) if (far.undecided.has(name)) missing(evidence, `_fields naming the virtual property or relationship ${name} of a linked record`, "idm-relationship/read");
    for (const name of picked) if (Object.hasOwn(far.fields, name)) setOwn(merged, name, far.fields[name] as JsonValue);
    setOwn(merged, "_rev", far.fields._rev ?? null);
    setOwn(merged, "_id", far.fields._id ?? null);
    return merged;
  };
  evidence.measured("_fields <relationship>/* adds the linked record's default fields; <has-one>/<field> adds that field; <has-many>/<field> adds only _id and _rev", RELATIONSHIPS);
  return Array.isArray(value) ? value.map(one) : one(value);
}

function platform(type: ManagedType, selector: string, evidence: Evidence): never {
  return missing(evidence, `reading ${type.name} ${selector}: AIC keeps ${platformProperties(type).join(" and ")} on this type ` +
    "itself, and the emulator does not", "idm-platform-property/read");
}
