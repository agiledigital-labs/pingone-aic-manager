/**
 * Links between managed records: what a relationship property holds, seen from either end.
 *
 * A record does not hold its links. Each link is one `Edge` whose two ends name a record and the
 * relationship property it shows under there, so a write on one side is at once visible from the
 * other (docs/api/10-managed-objects.md, "Relationships", 2026-12-27).
 */
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "../protocol.ts";
import { isDocument, setOwn } from "./document.ts";
import { IdmError, missing } from "./errors.ts";
import { INTERNAL_ROLES, isInternalRole } from "./internal-roles.ts";
import type { Evidence } from "./provenance.ts";
import type { Document, ManagedType, PropertyConfig } from "./types.ts";

export const RELATIONSHIPS = "docs/api/10-managed-objects.md (Relationships, 2026-12-27)";
export const COMPUTED = "docs/api/10-managed-objects.md (Computed properties, 2026-12-27)";

/** A relationship property's cardinality, or undefined for any other property. */
export function relationship(config: PropertyConfig | undefined): "one" | "many" | undefined {
  if (config?.type === "relationship") return "one";
  return config?.type === "array" && isDocument(config.items) && config.items.type === "relationship" ? "many" : undefined;
}

/** A relationship property as its type declares it: on the property itself (has-one) or on its `items` (has-many). */
export type Relation = {
  readonly type: ManagedType;
  readonly name: string;
  readonly kind: "one" | "many";
  readonly targets: readonly { readonly path: string; readonly notify: boolean }[];
  /** The property the link shows under on the far record; null when the far record does not see it. */
  readonly reverse: string | null;
  readonly validate: boolean;
  readonly notifySelf: boolean;
  /** The schema of `_refProperties`' own properties. */
  readonly declared: Document;
  readonly byDefault: boolean;
};

/** The relationships a property's change is passed on through. A has-many's is read from the property, not from its `items`. */
export const passedOn = (type: ManagedType, name: string): readonly string[] =>
  Object.hasOwn(type.schema.properties, name) ? strings(type.schema.properties[name]!.notifyRelationships) : [];

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];

export function relation(type: ManagedType, name: string): Relation | undefined {
  const config = Object.hasOwn(type.schema.properties, name) ? type.schema.properties[name] : undefined;
  const kind = relationship(config);
  if (!config || !kind) return undefined;
  const node = (kind === "one" ? config : config.items) as Document;
  const properties = isDocument(node.properties) && isDocument(node.properties._refProperties) ? node.properties._refProperties.properties : undefined;
  return {
    type, name, kind,
    targets: (Array.isArray(node.resourceCollection) ? node.resourceCollection : []).flatMap((one) =>
      isDocument(one) && typeof one.path === "string" ? [{ path: one.path, notify: one.notify === true }] : []),
    reverse: node.reverseRelationship === true && typeof node.reversePropertyName === "string" ? node.reversePropertyName : null,
    validate: node.validate === true,
    notifySelf: node.notifySelf === true,
    declared: isDocument(properties) ? properties : {},
    byDefault: config.returnByDefault === true,
  };
}

export const relations = (type: ManagedType): Relation[] =>
  Object.keys(type.schema.properties).flatMap((name) => relation(type, name) ?? []);

type End = { readonly record: string; readonly field: string | null };
type Edge = { readonly id: string; rev: number; ends: readonly [End, End]; properties: Document };

/** An edge as one of its records sees it. */
export type Link = { readonly edge: Edge; readonly far: string; readonly farField: string | null };

/** A link a write asks for. `properties` is undefined where the write says nothing of them. */
export type Wanted = { readonly far: string; readonly id: string | undefined; readonly properties: Document | undefined };

/** What a write changes in one relationship property. */
export type Change = {
  readonly relation: Relation;
  readonly removed: readonly Link[];
  readonly added: readonly Wanted[];
  readonly edited: readonly { readonly link: Link; readonly properties: Document }[];
};

export const collectionOf = (record: string): string => record.slice(0, record.lastIndexOf("/"));
export const idOf = (record: string): string => record.slice(record.lastIndexOf("/") + 1);

const target = (record: string): Document => ({ _refResourceCollection: collectionOf(record), _refResourceId: idOf(record) });

/** The value a relationship property reads as. `own` is the shape a subresource, and a post hook of the write that made the link, sees. */
export function reference(link: Link, own = false): Document {
  const { edge } = link;
  const identity: Document = { _id: edge.id, _rev: String(edge.rev) };
  return { ...(own ? identity : {}), _ref: link.far, ...target(link.far), _refProperties: { ...structuredClone(edge.properties), ...identity } };
}

/** The reference a computed property holds: no `_refProperties`. */
export const bareReference = (record: string): Document => ({ ...target(record), _ref: record });

export class Links {
  private edges = new Map<string, Edge>();
  private readonly newId: () => string;
  constructor(newId: () => string) { this.newId = newId; }

  /** A fork starts with copies of its parent's links. */
  inherit(parent: Links): void { this.edges = structuredClone(parent.edges); }

  /** The links `record` shows under `field`, oldest first. */
  from(record: string, field: string): Link[] {
    const links: Link[] = [];
    for (const edge of this.edges.values()) {
      const at = edge.ends.findIndex((end) => end.record === record && end.field === field);
      if (at >= 0) links.push(seen(edge, at));
    }
    return links;
  }

  add(relation: Relation, record: string, far: string, properties: Document): Link {
    const edge: Edge = { id: this.newId(), rev: 0, properties: withoutIdentity(properties),
      ends: [{ record, field: relation.name }, { record: far, field: relation.reverse }] };
    this.edges.set(edge.id, edge);
    return seen(edge, 0);
  }

  edit(link: Link, properties: Document): void {
    link.edge.properties = withoutIdentity(properties);
    link.edge.rev += 1;
  }

  /** Points an edge at another record, keeping its id. */
  retarget(link: Link, far: string, properties: Document): Link {
    const near = link.edge.ends[0].record === link.far && link.edge.ends[0].field === link.farField ? 1 : 0;
    const moved: End = { record: far, field: link.farField };
    link.edge.ends = near === 0 ? [link.edge.ends[0], moved] : [moved, link.edge.ends[1]];
    link.edge.properties = withoutIdentity(properties);
    link.edge.rev += 1;
    return seen(link.edge, near);
  }

  remove(link: Link): void { this.edges.delete(link.edge.id); }

  /** Every link that names the record, as the record sees it, with the property it shows under there. */
  naming(record: string): { readonly field: string | null; readonly link: Link }[] {
    return [...this.edges.values()].flatMap((edge) => {
      const at = edge.ends.findIndex((end) => end.record === record);
      return at < 0 ? [] : [{ field: edge.ends[at]!.field, link: seen(edge, at) }];
    });
  }
}

function seen(edge: Edge, at: number): Link {
  const far = edge.ends[1 - at]!;
  return { edge, far: far.record, farField: far.field };
}

function withoutIdentity(properties: Document): Document {
  const kept = structuredClone(properties);
  delete kept._id;
  delete kept._rev;
  return kept;
}

const refuse = (status: number, message: string): IdmError => new IdmError(status, message, undefined, undefined, true);

/** What the store tells the reader of a write about the records it may link to. */
export type Known = {
  readonly evidence: Evidence;
  /** Whether the emulator holds records of the collection (`managed/<type>`). */
  readonly modelled: (collection: string) => boolean;
  /** Undefined where nothing says: an internal role that is neither built in nor supplied. */
  readonly exists: (record: string) => boolean | undefined;
};

/** Reads one link of a write; AIC's refusal of a value that names no record it may link to. */
export function wanted(relation: Relation, value: JsonValue, known: Known): Wanted {
  const { evidence } = known;
  const path = `${relation.type.name}/${relation.name}`;
  const shape = () => refuse(400, `Invalid value format for relationship ${relation.kind === "one" ? "singleton" : "collection"}: ${relation.name}`);
  evidence.measured("a write links records by _ref, and AIC refuses one of the wrong shape, collection or target", RELATIONSHIPS);
  if (!isDocument(value)) throw shape();
  if (typeof value._ref !== "string") {
    if (typeof value._refResourceCollection === "string" && typeof value._refResourceId === "string") {
      evidence.measured("a link written into a record by _refResourceCollection and _refResourceId alone is an empty 500", RELATIONSHIPS);
      throw new IdmError(500, "", undefined, "");
    }
    if (relation.kind === "many") evidence.assumed("an object without a _ref in a relationship list is refused as a null item is");
    throw shape();
  }
  const ref = value._ref;
  const collection = collectionOf(ref);
  if (!relation.targets.some((one) => one.path === collection)) {
    if (relation.targets.length === 0) missing(evidence, `managed relationship: ${path}: it declares no resourceCollection, so what it may link to is unknown`, "idm-relationship/write");
    throw refuse(400, `Relationship ref, '${ref}', maps to an invalid collection of '${collection}', for field '${relation.name}' when it was expected to receive one of: '[${relation.targets.map((one) => one.path).join(", ")}]'`);
  }
  if (!known.modelled(collection)) missing(evidence, `managed relationship: ${path}: a link to ${collection}, which the supplied config/managed does not declare`, "idm-relationship/write");
  const exists = known.exists(ref);
  if (relation.validate && exists === undefined) {
    missing(evidence, `managed relationship: ${path}: a link to ${ref}, which is not a built-in role, and no internalRoles were supplied to say whether it exists`, "idm-relationship/write");
  }
  if (relation.validate && !exists) {
    evidence.measured("a link to a record that does not exist, the record being created included, is a 400", RELATIONSHIPS);
    throw refuse(400, `The referenced object '${ref}', does not exist`);
  }
  if (!relation.validate && isInternalRole(ref)) evidence.measured("validate: false accepts a link to an internal role that does not exist, and a read shows it", INTERNAL_ROLES);
  else if (!relation.validate) evidence.measured("validate: false accepts a link to a record that does not exist, which reads as no link", RELATIONSHIPS);
  const properties = value._refProperties;
  if (properties !== undefined && !isDocument(properties)) missing(evidence, `managed relationship: ${path}: a _refProperties that is not an object`, "idm-relationship/write");
  return { far: ref, id: isDocument(properties) && typeof properties._id === "string" ? properties._id : undefined,
    properties: isDocument(properties) ? withoutIdentity(properties) : undefined };
}

/** How the links a property has become the value a write leaves in it. */
export function compare(relation: Relation, current: readonly Link[], value: JsonValue, known: Known): Change {
  if (relation.kind === "many" && !Array.isArray(value)) {
    missing(known.evidence, `managed relationship: ${relation.type.name}/${relation.name}: a value that is not a list, which the caller's PolicyEvaluator let through and AIC's own policy refuses`, "idm-relationship/write");
  }
  const items = (relation.kind === "one" ? value === null ? [] : [value] : value as JsonValue[]).map((item) => wanted(relation, item, known));
  const left = [...current];
  const added: Wanted[] = [];
  const edited: { link: Link; properties: Document }[] = [];
  const kept = new Map<Wanted, Link>();
  const take = (item: Wanted, same: (link: Link) => boolean): void => {
    const at = left.findIndex((link) => link.far === item.far && same(link));
    if (at >= 0) kept.set(item, left.splice(at, 1)[0]!);
  };
  // Two links to one record (a subresource can make them) are told apart by their ids.
  for (const item of items) if (item.id !== undefined) take(item, (link) => link.edge.id === item.id);
  for (const item of items) if (!kept.has(item)) take(item, () => true);
  const plain = items.filter((item) => !kept.has(item) || item.id === undefined);
  if (plain.some((item) => items.some((other) => other !== item && other.far === item.far))) {
    known.evidence.measured("the same record twice in a relationship list is a 412", RELATIONSHIPS);
    throw new IdmError(412, "Duplicate relationship specified in relationship collection.", undefined, undefined, false, undefined,
      "org.forgerock.openidm.relationship.DuplicateRelationshipException");
  }
  for (const item of items) {
    const link = kept.get(item);
    if (!link) added.push(item);
    else if (item.properties !== undefined && !isDeepStrictEqual(item.properties, link.edge.properties)) edited.push({ link, properties: item.properties });
  }
  if (kept.size > 0) known.evidence.measured("a link a write names again keeps its id", RELATIONSHIPS);
  return { relation, removed: left, added, edited };
}

export const changes = (change: Change): boolean => change.removed.length + change.added.length + change.edited.length > 0;

/** `referencedRelationshipFields` as paths: a flat list is one path, a list of lists is several. */
function paths(value: unknown): string[][] | undefined {
  const names = (one: unknown): one is string[] => Array.isArray(one) && one.length > 0 && one.every((name) => typeof name === "string" && name !== "");
  if (names(value)) return [value];
  return Array.isArray(value) && value.length > 0 && value.every(names) ? value as string[][] : undefined;
}

export type Computed = { readonly paths: readonly (readonly string[])[]; readonly picked: readonly string[] | undefined; readonly flat: boolean };

/**
 * How AIC computes a virtual property from links (`queryConfig`), or undefined for a shape nothing measured. One whose
 * paths all start at a property the type lacks stored what a write sent for it, which is left a fault.
 */
export function computation(type: ManagedType, config: PropertyConfig | undefined): Computed | undefined {
  if (config === undefined || config.type !== "array" || config.isVirtual !== true || !isDocument(config.queryConfig)) return undefined;
  const { referencedRelationshipFields: from, referencedObjectFields: picked, flattenProperties: flat, ...other } = config.queryConfig;
  const found = paths(from);
  if (Object.keys(other).length > 0 || !found || flat !== undefined && typeof flat !== "boolean") return undefined;
  if (picked !== undefined && (picked === null || !Array.isArray(picked) || picked.length === 0 || strings(picked).length !== picked.length)) return undefined;
  if (!found.some((path) => relation(type, path[0]!))) return undefined;
  if (found.some((path) => Object.hasOwn(type.schema.properties, path[0]!) && !relation(type, path[0]!))) return undefined;
  return { paths: found, picked: picked === undefined ? undefined : strings(picked), flat: flat === true };
}

/**
 * Whether the type computes a property from what `changed` names on a record it reaches through `field`: a relationship
 * the path goes on through, or a field it picks there.
 */
export function computesFrom(type: ManagedType, field: string, changed: ReadonlySet<string>): boolean {
  return Object.values(type.schema.properties).some((config) => {
    const how = computation(type, config);
    return how !== undefined && how.paths.some(([first, next]) => first === field &&
      (next !== undefined ? changed.has(next) : how.picked?.some((name) => name === "*" || changed.has(name)) === true));
  });
}

/** The records a computed property's paths lead to from `record`, each once. */
export function reached(links: Links, computed: Computed, record: string): string[] {
  const found = new Set<string>();
  for (const path of computed.paths) {
    let at = [record];
    for (const name of path) at = at.flatMap((one) => links.from(one, name).map((link) => link.far));
    for (const one of at) found.add(one);
  }
  return [...found];
}

/** A computed property's value from the records its paths reach. `read` gives a far record's default fields. */
export function compute(computed: Computed, reachedRecords: readonly string[], read: (record: string) => Document | undefined, undecided: () => never): JsonValue[] {
  const values: JsonValue[] = [];
  for (const record of reachedRecords) {
    const far = read(record);
    if (!far) continue;
    if (computed.picked === undefined) {
      values.push(bareReference(record));
      continue;
    }
    const picked: Document = {};
    for (const name of computed.picked.includes("*") ? Object.keys(far) : computed.picked) {
      if (name !== "_id" && name !== "_rev" && Object.hasOwn(far, name)) setOwn(picked, name, far[name] as JsonValue);
    }
    if (!computed.flat) {
      values.push({ ...picked, _rev: far._rev ?? null, _id: far._id ?? null, ...bareReference(record) });
      continue;
    }
    if (computed.picked.includes("*")) undecided();
    for (const name of computed.picked) {
      const value = name === "_id" ? far._id : name === "_rev" ? far._rev : picked[name];
      for (const one of Array.isArray(value) ? value : [value]) {
        if (one !== undefined && one !== null && !values.some((other) => isDeepStrictEqual(other, one))) values.push(one);
      }
    }
  }
  return values;
}

/** The `_refProperties` whose value is not of the scalar type their schema declares. */
export function mistyped(by: Relation, properties: Document | undefined): string[] {
  return Object.entries(properties ?? {}).filter(([name, value]) => {
    const declared = Object.hasOwn(by.declared, name) ? by.declared[name] : undefined;
    const type = isDocument(declared) ? declared.type : undefined;
    if (typeof type !== "string" || value === null) return false;
    return type === "integer" ? !Number.isInteger(value) : type === "array" ? !Array.isArray(value) : type === "object" ? !isDocument(value) : typeof value !== type;
  }).map(([name]) => name);
}
