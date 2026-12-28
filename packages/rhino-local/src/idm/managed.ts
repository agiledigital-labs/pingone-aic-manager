import { EmulationFailure, emulationFailure } from "../emulation.ts";
/** Managed repository and measured lifecycle chains. Scripts own JVM execution only. */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { HostCallError } from "../runner.ts";
import type { JsonValue } from "../protocol.ts";
import type { JsonStorage, LinkStorage, StorageKind } from "./config.ts";
import { checkRead, checkRelationship, checkUnset, checkWrite } from "./capabilities.ts";
import { ARRAY_NULL_TIMING, ASSUMED_POLICY, emptyOnNull, implicitPolicy, judgeValue, POLICY_MEASURED, POLICY_SOURCE, policyRefusalDetail, spellingKnown } from "./policy.ts";
import type { ValueVerdict } from "./policy.ts";
import { isDocument, applyPatch, document, fields, own, refuseNullPatch, setOwn } from "./document.ts";
import { DATES, storeDates } from "./dates.ts";
import { IdmError, invalidInput, missing } from "./errors.ts";
import { type Filter, type Operator, type RuleDimension, type StringPolicy, type StringRule, classifyFilter, fieldRule, fieldValue, illegalAssertion, negationNeedsValue, matchesFilter, pointerParts } from "./filter.ts";
import type { Evidence } from "./provenance.ts";
import { INTERNAL_ROLE, INTERNAL_ROLES, type InternalRoles, isInternalRole, ROLE_MEMBERS } from "./internal-roles.ts";
import { type Change, changes, collectionOf, compare, computation, compute, COMPUTED, computesFrom, idOf, type Known, type Link, Links, mistyped, passedOn, reached, reference, type Relation, relation, relations, relationship, RELATIONSHIPS, wanted } from "./relationships.ts";
import type { Invocation, Scripts } from "./scripts.ts";
import type { DeclaredSyncs } from "./sync.ts";
import type { Document, ManagedType, PolicyEvaluator, RestRequest } from "./types.ts";
import { computed, type Far, isPrivate, isVirtual, keptByPut, type Lane, unsetRelationship, view } from "./visibility.ts";

/** The encoded password body is unmeasured beyond its shape; its HMAC key is the id source, random unless seeded. */
const PASSWORD_BODY_ASSUMED = "opaque password body uses 70 hex characters from an HMAC-SHA512 keyed by the IDM id source (random unless seeded); commit timing is unmeasured";

export type Operation = {
  request: RestRequest;
  context: Document;
  internal: boolean;
  /** An AM journey's call: its reads of alpha_user never carry `password` (doc 25, 2026-11-25). */
  journey?: boolean;
  /** The update AIC runs itself on a record that a changed link notifies. */
  notified?: boolean;
};
export type Reply = { status: number; body: JsonValue; rawBody?: string };

export function header(request: RestRequest, name: string): string | undefined {
  return Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

export function revision(request: RestRequest): string | undefined {
  const value = header(request, "If-Match");
  if (value !== undefined) return value.replace(/^"|"$/g, "");
  const body = request.body;
  return body && !Array.isArray(body) && typeof body === "object" && typeof own(body, "_rev") === "string" ? own(body, "_rev") as string : undefined;
}

/** The top-level property each operation of a PATCH names. */
export const patchedNames = (operations: JsonValue | undefined): string[] => (Array.isArray(operations) ? operations : []).map((raw) =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? pointerParts(String(raw.field ?? ""))[0] ?? "" : "");

/** Fifty PATCHes at once took up to forty attempts each (docs/api/10-managed-objects.md). */
const MAX_ATTEMPTS = 100;

const empty = (value: JsonValue | undefined): boolean => value === null || value === undefined || Array.isArray(value) && value.length === 0;
/** The relationships of the type that a record's content, or a PATCH, names. */
const namedRelations = (type: ManagedType, names: readonly string[]): Relation[] => [...new Set(names)].flatMap((name) => relation(type, name) ?? []);

/** A write's links, ready to be applied: nothing after `planned` can refuse them. */
type Plan = { readonly record: string; readonly changes: readonly Change[] };

/** A link that a write made, changed or removed, and the property it was written through. */
type Touched = { readonly by: Relation; readonly link: Link };

/** What the caller of an update sees of its relationships. */
type Shown = { readonly named: boolean; readonly changedByPatch: boolean };

export class ManagedStore {
  private cookieKey = randomBytes(32);
  // Body syntax is unmeasured: recognize our opaque tokens by issuance, not a guessed regex.
  private passwordTokens = new Map<string, string>();
  private readonly records: Map<string, Document>;
  /** Array properties `materialize` injected per record, which a query reads as absent (round-5 P3-6). */
  private materialized = new Map<string, Set<string>>();
  private readonly scripts: Scripts;
  private readonly evidence: Evidence;
  private readonly policy: PolicyEvaluator | undefined;
  /** Whether a type's top-level property is JSON in DS, and through which mapping (`IdmConfig.jsonStored`). */
  private readonly jsonStored: (type: string, field: string) => JsonStorage;
  private readonly sync: DeclaredSyncs;
  /** How the repository stores a type (`IdmConfig.storage`): only an explicitly mapped one reads unset properties as null. */
  private readonly storage: (type: string) => StorageKind;
  /** How a relationship property's links are stored (`IdmConfig.linkStorage`). */
  private readonly linkStorage: (type: string, field: string) => LinkStorage;
  private readonly newId: () => string;
  /** The type a collection's records have, or undefined for one the supplied config does not declare. */
  private readonly typeOf: (name: string) => ManagedType | undefined;
  private readonly roles: InternalRoles;
  private readonly links: Links;
  constructor(
    records: Map<string, Document>,
    scripts: Scripts,
    evidence: Evidence,
    policy: PolicyEvaluator | undefined,
    jsonStored: (type: string, field: string) => JsonStorage,
    sync: DeclaredSyncs,
    storage: (type: string) => StorageKind,
    linkStorage: (type: string, field: string) => LinkStorage,
    typeOf: (name: string) => ManagedType | undefined,
    roles: InternalRoles,
    /** The `_id` of a created object that names none, and the key of an alpha_user password's encoded body. */
    newId: () => string = randomUUID,
  ) {
    this.newId = newId;
    this.records = records;
    this.scripts = scripts;
    this.evidence = evidence;
    this.policy = policy;
    this.jsonStored = jsonStored;
    this.sync = sync;
    this.storage = storage;
    this.linkStorage = linkStorage;
    this.typeOf = typeOf;
    this.roles = roles;
    this.links = new Links(newId);
  }

  inheritLinks(parent: ManagedStore): void { this.links.inherit(parent.links); }

  /** Forks retain continuation credentials; offset cookies use each fork's current rows. */
  inheritCookies(parent: ManagedStore): void { this.cookieKey = Buffer.from(parent.cookieKey); }

  /** A fork's records are copies of the parent's, so it copies which of their arrays were injected. */
  inheritMaterialized(parent: ManagedStore): void {
    this.materialized = new Map([...parent.materialized].map(([key, names]) => [key, new Set(names)]));
  }

  /** Token validity knowledge is shared by a fork family; record state remains isolated. */
  inheritPasswordTokens(parent: ManagedStore): void { this.passwordTokens = parent.passwordTokens; }

  async dispatch(type: ManagedType, id: string | undefined, op: Operation): Promise<Reply> {
    const { request } = op;
    const action = request.query?._action;
    // Configuration shape checks ran before routing. Finish known absence and
    // implemented rejections before inspecting storage capabilities.
    if (request.method === "POST" && id === undefined && action !== undefined && action !== "create") return this.action(type, id, op);
    if (request.method === "PATCH" && id !== undefined) refuseNullPatch(request.body, this.evidence);
    if (id !== undefined && (["GET", "PATCH", "DELETE"].includes(request.method) ||
        (request.method === "PUT" && revision(request) !== undefined))) {
      const existing = this.stored(type, id);
      if (request.method === "DELETE") this.checkRevision(existing, request);
    }
    const noneMatch = header(request, "If-None-Match");
    if (noneMatch !== undefined && noneMatch !== "*") missing(this.evidence, "If-None-Match other than star");
    checkRead(type, this.evidence);
    this.evidence.measured("managed CRUD status and response shapes", "docs/api/10-managed-objects.md");
    if (request.method === "GET") {
      if (id !== undefined) return { status: 200, body: await this.read(type, id, op) };
      return { status: 200, body: await this.query(type, op) };
    }
    if (request.method === "POST" && action !== undefined && action !== "create") return this.action(type, id, op);
    if (request.method === "POST") {
      if (action === undefined) this.evidence.assumed("bare managed POST maps to create");
      const body = document(request.body);
      return this.create(type, id ?? (typeof body._id === "string" ? body._id : this.newId()), op);
    }
    if (id === undefined) missing(this.evidence, `managed collection method ${request.method}`);
    if (request.method === "PUT") {
      if (revision(request) !== undefined) return this.update(type, id, op, false);
      const prepared = await this.prepare(type, id, op, null, "create");
      if (this.records.has(this.key(type, id))) {
        if (header(request, "If-None-Match") === "*") throw this.exists();
        this.evidence.measured("unconditional PUT discards create-chain mutations before update");
        return this.update(type, id, op, true);
      }
      return this.commitCreate(type, id, op, prepared);
    }
    if (request.method === "PATCH") return this.update(type, id, op, false);
    return this.delete(type, id, op);
  }

  private key(type: ManagedType, id: string): string { return `managed/${type.name}/${id}`; }

  private stored(type: ManagedType, id: string): Document {
    const record = this.records.get(this.key(type, id));
    if (!record) {
      this.evidence.assumed("missing-record message omits tenant directory DN");
      throw new IdmError(404, "No Such Entry");
    }
    return structuredClone(record);
  }

  private exists(): IdmError {
    this.evidence.assumed("duplicate-create message omits tenant directory DN");
    return new IdmError(412, "Entry Already Exists");
  }

  private invocation(type: ManagedType, id: string, op: Operation, method: string, object: Document | null, oldObject: Document | null, newObject: Document | null): Invocation {
    const path = this.key(type, id);
    const query = op.request.query ?? {};
    const request: Document = { method, resourcePath: id, fields: fields(query._fields),
      additionalParameters: Object.fromEntries(Object.entries(query).filter(([key]) => !key.startsWith("_"))) };
    if (["create", "update", "action"].includes(method)) request.content = op.request.body ?? null;
    if (method === "create") request.newResourceId = id;
    if (["update", "patch", "delete"].includes(method)) request.revision = revision(op.request) ?? null;
    if (method === "patch") request.patchOperations = op.request.body ?? [];
    if (method === "action") request.action = query._action ?? null;
    return { request, context: op.context, resourceName: path, object, oldObject, newObject };
  }

  private checkRevision(object: Document, request: RestRequest): void {
    const expected = revision(request);
    if (expected !== undefined && expected !== "*" && expected !== object._rev) {
      this.evidence.assumed("revision mismatch message and precondition timing");
      throw new IdmError(412, "Revision mismatch");
    }
  }

  /** Whether an unset property of the type reads as null or `[]` (a user, an explicitly mapped type) or is left out. */
  private wide(type: ManagedType): boolean {
    const storage = this.storage(type.name);
    if (storage === "unknown") this.evidence.assumed(`${type.name} is stored as a generic type, whose unset properties are left out: no supplied config/repo.ds says`);
    else if (storage === "explicit" && type.name !== "alpha_user") this.evidence.assumed(`${type.name} is explicitly mapped, so its unset properties read as null or [] as alpha_user's do`);
    else this.evidence.measured(storage === "generic" ? "an unset property of a generic type is left out of every read, even when named" :
      "an unset alpha_user property reads as null or []", "docs/api/10-managed-objects.md");
    return storage === "explicit";
  }

  private materialize(type: ManagedType, object: Document, injected?: Set<string>): Document {
    if (!this.wide(type)) return object;
    for (const [name, config] of Object.entries(type.schema.properties)) {
      if (!Object.hasOwn(object, name) && !relationship(config) && !isVirtual(config)) {
        Object.defineProperty(object, name, {
          value: config.type === "array" ? [] : null, writable: true, enumerable: true, configurable: true,
        });
        if (config.type === "array") injected?.add(name);
      }
    }
    return object;
  }

  /**
   * Which arrays of the record now stored at `key` are still the `[]` this emulator injected: those
   * injected by this write, and those injected earlier that a PATCH left alone. An unset
   * multi-valued attribute reads back as `[]` (doc 10), so a query must see it as absent; `pr` on
   * an explicitly written `[]` stays unmeasured.
   */
  private remember(key: string, record: Document, injected: Set<string>, patch?: JsonValue): void {
    const named = new Set((Array.isArray(patch) ? patch : []).map((op) =>
      op && typeof op === "object" && !Array.isArray(op) ? String(op.field ?? "").replace(/^\//, "").split("/")[0] : ""));
    for (const name of patch === undefined ? [] : this.materialized.get(key) ?? []) {
      const value = record[name];
      if (!named.has(name) && Array.isArray(value) && value.length === 0) injected.add(name);
    }
    if (injected.size) this.materialized.set(key, injected); else this.materialized.delete(key);
  }

  /** The record as a query reads it: injected arrays absent. */
  private queried(key: string, row: Document): Document {
    const names = this.materialized.get(key);
    if (!names) return row;
    const view: Document = { ...row };
    for (const name of names) if (Array.isArray(view[name]) && (view[name] as JsonValue[]).length === 0) delete view[name];
    return view;
  }

  /** `filter` for one record, with each leaf on one of `relationships` settled: whether it holds a link for a `pr`, false for the rest. */
  private settleLinks(filter: Filter, key: string, relationships: ReadonlyMap<string, Relation>): Filter {
    switch (filter.kind) {
      case "and": case "or": return { ...filter, left: this.settleLinks(filter.left, key, relationships), right: this.settleLinks(filter.right, key, relationships) };
      case "not": return { ...filter, inner: this.settleLinks(filter.inner, key, relationships) };
      case "pr": case "cmp": {
        const [name = "", ...rest] = pointerParts(filter.field), by = relationships.get(name);
        return by ? { kind: filter.kind === "pr" && rest.length === 0 && this.linked(key, by).length > 0 ? "true" : "false" } : filter;
      }
      default: return filter;
    }
  }

  readIdentity(key: string): Document | null {
    const row = this.records.get(key);
    if (!row) return null;
    const { password: _password, ...record } = structuredClone(this.queried(key, row));
    return record;
  }

  /** AM writes the directory entry itself: no policy, hook or sync mapping sees it. */
  storeIdentity(type: ManagedType, id: string, changes: Document): void {
    const key = `managed/${type.name}/${id}`;
    const row = this.stored(type, id);
    const { userName } = changes;
    if (typeof userName === "string" && [...this.records].some(([other, record]) => other !== key && other.startsWith(`managed/${type.name}/`) &&
        typeof record.userName === "string" && record.userName.toLowerCase() === userName.toLowerCase()))
      missing(this.evidence, "idRepository.getIdentity().store: a uid another user has (AIC throws an IdentityUpdateException, ldap exception 19)", "identity-store/duplicate-uid");
    const record: Document = { ...structuredClone(this.queried(key, row)), _rev: String(Number(row._rev) + 1) };
    for (const [name, value] of Object.entries(changes)) if (value === null) delete record[name]; else setOwn(record, name, value);
    const injected = new Set<string>();
    this.records.set(key, structuredClone(this.materialize(type, record, injected)));
    this.remember(key, record, injected);
  }

  private async read(type: ManagedType, id: string, op: Operation, readHook = true, selectors = fields(op.request.query?._fields)): Promise<Document> {
    return this.projectVisible(type, await this.retrieve(type, id, op, readHook, selectors), selectors, op);
  }

  /** Whether a link to the record shows. One to a managed record that is not there does not. */
  private shows(far: string): boolean { return isInternalRole(far) || this.records.has(far); }

  /** The links a record shows under a relationship. */
  private linked(record: string, one: Relation): Link[] {
    const found = this.links.from(record, one.name).filter((link) => this.shows(link.far));
    if (one.kind === "one" && found.length > 1) missing(this.evidence, `managed relationship: ${record}/${one.name}: more than one link from a has-one relationship`, "idm-relationship/read");
    return found;
  }

  /** Puts the relationships' values on `object`, which a stored record does not hold. `own`: ids of the links to show in a subresource's shape. */
  private attach(record: string, object: Document, wanted: readonly Relation[], own?: ReadonlySet<string>): Document {
    for (const one of wanted) {
      const values = this.linked(record, one).map((link) => reference(link, own?.has(link.edge.id)));
      setOwn(object, one.name, one.kind === "many" ? values : values[0] ?? null);
    }
    return object;
  }

  /** `attach` as it will be once the plan is applied. A link still to be made has no id. */
  private attachPlanned(plan: Plan, object: Document, wanted: readonly Relation[]): Document {
    this.attach(plan.record, object, wanted);
    for (const { relation: by, removed, added } of plan.changes) {
      if (!wanted.some((one) => one.name === by.name)) continue;
      const gone = new Set(removed.map((link) => link.edge.id));
      const values: Document[] = [...this.linked(plan.record, by).filter((link) => !gone.has(link.edge.id)).map((link) => reference(link)),
        ...added.filter((item) => this.shows(item.far)).map((item) => ({ _ref: item.far }))];
      setOwn(object, by.name, by.kind === "many" ? values : values[0] ?? null);
    }
    return object;
  }

  /** Whether `config/repo.ds` maps the relationship to attributes of its own. */
  private mapped(type: ManagedType, name: string): boolean {
    const storage = this.linkStorage(type.name, name);
    if (storage === "unknown") this.evidence.assumed(`${type.name}/${name} is a generic relationship: no supplied config/repo.ds says`);
    return storage === "reference" || storage === "reverse";
  }

  /** The relationships a read with these selectors returns. */
  private selected(type: ManagedType, selectors: readonly string[]): Relation[] {
    const everything = selectors.length === 0 || selectors.includes("*");
    const heads = new Set(selectors.map((selector) => pointerParts(selector)[0] ?? ""));
    return relations(type).filter((one) => heads.has(one.name) || heads.has("*_ref") || everything && one.byDefault);
  }

  /** The default fields of a record at the other end of a link, without its own relationships. */
  private far(record: string, op: Operation, mapped: boolean): Far | undefined {
    if (isInternalRole(record)) return { fields: { ...this.role(record), privileges: null, temporalConstraints: null }, revision: mapped, undecided: new Set([ROLE_MEMBERS]) };
    const stored = this.records.get(record);
    const type = this.typeOf(collectionOf(record).slice("managed/".length));
    if (!stored || !type) return undefined;
    const fields = this.projectVisible(type, stored, [], op);
    const links = relations(type).map((one) => one.name);
    for (const name of links) delete fields[name];
    const undecided = Object.entries(type.schema.properties).filter(([, config]) => isVirtual(config) && config.returnByDefault !== true).map(([name]) => name);
    return { fields, revision: mapped, undecided: new Set([...undecided, ...links]) };
  }

  /** An internal role's own fields, as a read through a link shows them. */
  private role(record: string): Document {
    const role = this.roles.get(record);
    if (!role) missing(this.evidence, `managed relationship: the fields of ${record}, which no internalRoles describe`, "idm-relationship/read");
    this.evidence.measured("a read through a link to an internal role shows its name, description and condition, and null for its privileges and temporalConstraints", INTERNAL_ROLES);
    if (role._rev === "0") this.evidence.assumed("an internal role supplied without a _rev is at revision 0");
    return role;
  }

  /** What a computed property reads of a record its paths lead to. */
  private reachedRecord(record: string, picked: readonly string[] | undefined): Document | undefined {
    if (isInternalRole(record)) missing(this.evidence, `property behavior queryConfig: a property computed from ${record}`);
    const stored = this.records.get(record);
    const type = this.typeOf(collectionOf(record).slice("managed/".length));
    if (!stored || !type) return undefined;
    const visible = (picked ?? []).includes("*") ? view(type, this.attach(record, structuredClone(stored), relations(type).filter((one) => one.byDefault)), [],
      { lane: "rest", wide: this.wide(type) }, this.evidence) : structuredClone(stored);
    if ((picked ?? []).includes("*") && relations(type).some((one) => one.byDefault)) this.evidence.assumed("a computed property that picks every field sees the linked record's returnByDefault relationships as the whole write leaves them");
    for (const name of picked ?? []) if (relation(type, name)) missing(this.evidence, `property behavior queryConfig: referencedObjectFields naming a relationship: ${type.name}/${name}`);
    return visible;
  }

  /** Sets the record's computed properties from the links as they are now. */
  private recompute(type: ManagedType, key: string, record: Document): void {
    for (const [name, config] of Object.entries(type.schema.properties)) {
      const how = computation(type, config);
      if (!how) continue;
      this.evidence.measured("a property computed from relationships (queryConfig) is stored on each write of its record, and is not computed again when a linked record changes", COMPUTED);
      setOwn(record, name, compute(how, reached(this.links, how, key), (far) => this.reachedRecord(far, how.picked), () =>
        missing(this.evidence, `property behavior queryConfig: ${type.name}/${name}: flattenProperties with every field picked`)));
    }
  }

  private known(): Known {
    return { evidence: this.evidence,
      exists: (record) => !isInternalRole(record) ? this.records.has(record) : this.roles.get(record) ? true : this.roles.complete ? false : undefined,
      modelled: (collection) => collection === INTERNAL_ROLE || collection.startsWith("managed/") && this.typeOf(collection.slice("managed/".length)) !== undefined };
  }

  /** Refuses links to a record whose own side of the relationship is a has-one that already holds another. */
  private checkFree(change: Change): void {
    const { reverse } = change.relation;
    if (reverse === null) return;
    for (const item of change.added) {
      if (isInternalRole(item.far) && reverse === ROLE_MEMBERS) continue; // A has-many.
      const type = this.typeOf(collectionOf(item.far).slice("managed/".length));
      const other = type && relation(type, reverse);
      if (!other) missing(this.evidence, `managed relationship: ${change.relation.type.name}/${change.relation.name}: its reversePropertyName ${reverse} is not a relationship of ${collectionOf(item.far)}`, "idm-relationship/write");
      if (other.kind !== "one") continue;
      const held = this.links.from(item.far, reverse).find((link) => !change.removed.some((gone) => gone.edge.id === link.edge.id));
      if (!held) continue;
      this.evidence.measured("a link to a record whose has-one side already holds another is refused", RELATIONSHIPS);
      throw new IdmError(400, `Field '${reverse}' of managed object '${idOf(item.far)}' is not null, and thus not available for assignment since there is an existing relationship to '${held.far}'`, undefined, undefined, true);
    }
  }

  /** What a write's relationship values change. `loaded` are the values the write started from, which are no change. */
  private planned(type: ManagedType, record: string, object: Document, loaded: Document): Plan {
    const planned: Change[] = [];
    for (const one of relations(type)) {
      const value = object[one.name];
      if (value === undefined || Object.hasOwn(loaded, one.name) && isDeepStrictEqual(value, loaded[one.name])) continue;
      this.evidence.assumed("a write's links are checked after policy and the store hooks");
      const change = compare(one, this.links.from(record, one.name), value, this.known());
      if (change.added.some((item) => item.far === record)) missing(this.evidence, `managed relationship: ${type.name}/${one.name}: a link from ${record} to itself`, "idm-relationship/write");
      this.checkFree(change);
      if (changes(change)) planned.push(change);
    }
    return { record, changes: planned };
  }

  /** Applies a plan's links and says which are new, and what each changed link names at its other end. */
  private relink(type: ManagedType, plan: Plan): { readonly added: Set<string>; readonly touched: Touched[]; readonly moved: boolean } {
    const added = new Set<string>();
    const touched: Touched[] = [];
    for (const { relation: by, removed, added: news, edited } of plan.changes) {
      for (const link of removed) {
        this.links.remove(link);
        touched.push({ by, link });
      }
      for (const { link, properties } of edited) {
        this.links.edit(link, properties);
        touched.push({ by, link });
      }
      for (const item of news) {
        const link = this.links.add(by, plan.record, item.far, item.properties ?? {});
        added.add(link.edge.id);
        touched.push({ by, link });
      }
    }
    const holders = new Set(touched.flatMap(({ by, link }) => this.holders(type, plan.record, by.name, link)));
    const moved = holders.delete(plan.record);
    for (const far of holders) this.moveRevision(far);
    return { added, touched, moved };
  }

  /** The records whose `_rev` a change of the link moves: the ends that hold it in an attribute of their own. */
  private holders(type: ManagedType, record: string, name: string, link: Link): string[] {
    const other = this.typeOf(collectionOf(link.far).slice("managed/".length));
    const near = this.linkStorage(type.name, name);
    const far = other && link.farField !== null ? this.linkStorage(other.name, link.farField) : "generic";
    if (near === "unknown") this.evidence.assumed(`${type.name}/${name} is a generic relationship, whose links are in no record's _rev: no supplied config/repo.ds says`);
    else this.evidence.measured(near === "generic" ? "a change of a generic relationship's links leaves _rev as it was on both records" :
      "a change of a mapped relationship's links, from either end, moves the _rev of the record that holds the reference", RELATIONSHIPS);
    return [...(near === "reference" ? [record] : []), ...(far === "reference" ? [link.far] : [])];
  }

  private moveRevision(key: string): void {
    const row = this.records.get(key);
    if (row) this.records.set(key, { ...row, _rev: String(Number(row._rev) + 1) });
  }

  /** What an update left different in a record, by property. */
  private changed(before: Document | undefined, after: Document | undefined): string[] {
    const names = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
    if (before && [...names].some((name) => !Object.hasOwn(before, name) && empty(after?.[name])))
      this.evidence.assumed("null or [] put where a record had no value is a change that notifyRelationships passes on, and in a create it is not");
    return [...names].filter((name) => name !== "_id" && name !== "_rev" && !isDeepStrictEqual(before?.[name], after?.[name]));
  }

  /**
   * Runs an update of each record that a write of `record` notifies: what `passOn` finds, then the far record of a
   * changed link where the property's `resourceCollection` says `notify`. `changed` is empty where the write did not
   * update `record` itself. A record is updated once for each way the change reaches it, and not again on the way it came.
   */
  private async spread(record: string, touched: readonly Touched[], changed: readonly string[], op: Operation): Promise<void> {
    // In this order, a two-record cycle gives each record the two updates that were measured.
    await this.passOn(record, changed, op, []);
    for (const { by, link } of touched) {
      if (!by.targets.some((one) => one.path === collectionOf(link.far) && one.notify)) continue;
      this.evidence.measured("a changed link updates the record at its other end only where its resourceCollection entry has notify: true", RELATIONSHIPS);
      await this.reach(link, op, []);
    }
  }

  private async reach(link: Link, op: Operation, way: readonly string[]): Promise<void> {
    if (way.includes(link.far)) {
      if (way.length > 2) this.evidence.assumed("a cycle of three or more records stops where it comes back, as a two-record one does");
      return;
    }
    const changed = await this.touch(link.far, op);
    if (changed) await this.passOn(link.far, [...new Set([...changed, ...(link.farField === null ? [] : [link.farField])])], op, [...way, link.far]);
  }

  /**
   * Follows `notifyRelationships` from each changed property of an updated record. Where only relationships that have it
   * changed, it reaches the records that compute a property from something that changed, and otherwise every record.
   */
  private async passOn(record: string, changed: readonly string[], op: Operation, way: readonly string[]): Promise<void> {
    const type = this.typeOf(collectionOf(record).slice("managed/".length));
    if (!type || !this.records.has(record)) return;
    const from = changed.filter((name) => passedOn(type, name).length > 0);
    if (from.length === 0) return;
    this.evidence.measured("a changed property's notifyRelationships updates the records they link to: all of them for an ordinary property, those that compute from the change for a relationship", RELATIONSHIPS);
    if (from.filter((name) => relation(type, name)).length > 1) this.evidence.assumed("two changed relationships with notifyRelationships each update a linked record");
    const all = from.some((name) => !relation(type, name));
    const names = new Set(changed);
    for (const name of from) for (const through of passedOn(type, name)) {
      const next = relation(type, through);
      if (!next) missing(this.evidence, `property behavior notifyRelationships: ${type.name}/${name}: it names ${through}, which is not a relationship`, "idm-relationship/write");
      for (const link of this.linked(record, next)) {
        const far = this.typeOf(collectionOf(link.far).slice("managed/".length));
        if (all || far && link.farField !== null && computesFrom(far, link.farField, names)) await this.reach(link, op, way);
      }
    }
  }

  /** The update AIC runs on a record it notifies, and what it changed. One that fails leaves the record as it was, and says nothing. */
  private async touch(record: string, op: Operation): Promise<string[] | undefined> {
    const stored = this.records.get(record);
    const type = this.typeOf(collectionOf(record).slice("managed/".length));
    if (!stored || !type) return undefined;
    this.evidence.measured("a notified record runs a whole update, hooks included, and its failure is not the writer's", RELATIONSHIPS);
    this.evidence.assumed("a notified record's stored values are not judged by policy again, and it is notified after the writer's commit and before its post hook");
    try {
      await this.update(type, idOf(record), { context: op.context, internal: true, notified: true,
        request: { method: "PUT", path: record } }, false);
    } catch (error) {
      const fatal = emulationFailure(error);
      if (fatal) throw new EmulationFailure(fatal);
      if (!(error instanceof IdmError) && !(error instanceof HostCallError)) throw error;
      this.evidence.assumed("a notified record whose update fails passes nothing on");
      return undefined;
    }
    return this.changed(stored, this.records.get(record));
  }

  /** The record as its read hooks leave it, before anything is hidden. */
  private async retrieve(type: ManagedType, id: string, op: Operation, readHook: boolean, selectors: string[]): Promise<Document> {
    const object = this.attach(this.key(type, id), this.stored(type, id), this.selected(type, selectors));
    if (relations(type).length > 0) this.evidence.assumed("a read hook sees the relationships that the read returns");
    if (!readHook) this.evidence.assumed("executeOnRetrieve request.method is query");
    this.evidence.measured(readHook ? "managed read hook order and bindings" : "query executeOnRetrieve hook order and bindings");
    const invocation = this.invocation(type, id, op, readHook ? "read" : "query", object, null, null);
    await this.scripts.hook(type, "onRetrieve", invocation);
    await this.scripts.properties(type, "onRetrieve", invocation, selectors);
    if (readHook) await this.scripts.hook(type, "onRead", invocation);
    return object;
  }

  private encodePassword(type: ManagedType, object: Document, prior: Document | null = null): void {
    if (!Object.hasOwn(object, "password")) return;
    // A record created without a password is stored with `password: null` (materialize fills every schema
    // property). Writing it back unchanged is not a password write; a change to or from null stays loud.
    if (["alpha_user", "bravo_user"].includes(type.name) && object.password === null && prior?.password === null) return;
    if (type.name === "bravo_user") missing(this.evidence, "bravo_user password semantics");
    if (type.name !== "alpha_user") return;
    if (typeof object.password !== "string") missing(this.evidence, "alpha_user password without measured string value");
    this.evidence.assumed(PASSWORD_BODY_ASSUMED);
    if (object.password.startsWith("{PBKDF2-HMAC-SHA256}")) {
      if (!this.passwordTokens.has(object.password)) missing(this.evidence, "alpha_user password prefixed body is unmeasured");
      this.evidence.measured("alpha_user encoded password survives update, password PATCH and cross-record create verbatim", "orchestrator p25, 2026-11-02; docs/api/10-managed-objects.md");
      return;
    }
    if (/^\{[^}]*\}/.test(object.password)) missing(this.evidence, "alpha_user password scheme is unmeasured");
    const plain = object.password;
    object.password = "{PBKDF2-HMAC-SHA256}" + createHmac("sha512", this.newId()).update(plain).digest("hex").slice(0, 70);
    this.passwordTokens.set(object.password, plain);
  }

  /** Whether `candidate` is the plain text a token this store issued was made from. A token it never issued verifies nothing. */
  verifyPassword(token: string, candidate: string): boolean {
    return this.passwordTokens.get(token) === candidate;
  }

  private lane(op: Operation): Lane { return op.internal ? op.journey ? "journey" : "script" : "rest"; }

  /** What `op`'s caller sees of a record, in a read, a query or a write's response. */
  private projectVisible(type: ManagedType, object: Document, selectors: string[], op: Operation, shown?: Shown): Document {
    if (type.name === "bravo_user" && typeof object.password === "string") missing(this.evidence, "bravo_user password semantics");
    const result = view(type, object, selectors, { lane: this.lane(op), wide: this.wide(type), changedByPatch: shown?.changedByPatch === true,
      attachedOnly: shown?.named === true, far: (record, through) => this.far(record, op, this.mapped(type, through)) }, this.evidence);
    if (type.name === "bravo_user") this.evidence.assumed("a bravo_user without a password reads as an alpha_user without one does");
    else if (type.name !== "alpha_user") return result;
    if (op.internal && op.journey) {
      // Measured 2026-11-25 inside a journey script: openidm.read (default, ["*"], ["password"]) and
      // openidm.query (default and _fields "password") never return `password`, for a user created with
      // one (a `password pr` filter proves it is stored) and one created without.
      this.evidence.measured(
        "a journey's openidm read and query of alpha_user never carry password, stored or not",
        "docs/api/25-journey-runtime.md (Create Object without a password, 2026-11-25)",
      );
      delete result.password;
    } else if (op.internal) {
      if (Object.hasOwn(result, "password")) {
        if (result.password === null) {
          this.evidence.measured("an IDM script reads a null password on a user created without one", "docs/api/10-managed-objects.md");
          return result;
        }
        if (typeof result.password !== "string") missing(this.evidence, "alpha_user password without measured string value");
        if (!result.password.startsWith("{PBKDF2-HMAC-SHA256}")) missing(this.evidence, "alpha_user password representation after retrieval hooks");
        this.evidence.measured("alpha_user internal read/query exposes encoded password prefix", "orchestrator p22/p23, 2026-11-02; docs/api/10-managed-objects.md");
        this.evidence.assumed(PASSWORD_BODY_ASSUMED);
      }
    } else {
      this.evidence.measured("alpha_user HTTP GET omits password", "docs/api/10-managed-objects.md");
      if (selectors.includes("password")) this.evidence.assumed("external password projection also omits the field");
      delete result.password;
    }
    return result;
  }

  private patch(type: ManagedType, object: Document, op: Operation): Document {
    const operations = op.request.body;
    const normalized = type.name === "alpha_user" && op.internal && Array.isArray(operations) ? operations.map((raw) => {
      if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.operation === "replace" && raw.field === "password") {
        this.evidence.measured("alpha_user internal password PATCH accepts bare password field", "orchestrator p25, 2026-11-02; docs/api/10-managed-objects.md");
        return { ...raw, field: "/password" };
      }
      return raw;
    }) : operations;
    const patched = applyPatch(object, normalized, this.evidence);
    for (const one of namedRelations(type, patchedNames(operations))) if (!Object.hasOwn(patched, one.name)) setOwn(patched, one.name, null);
    return patched;
  }

  private async prepare(type: ManagedType, id: string, op: Operation, oldObject: Document | null, method: "create" | "update"): Promise<Document> {
    const object = op.request.method === "PATCH" && oldObject ?
      this.patch(type, oldObject, op) : document(op.request.body);
    this.evidence.assumed("undeclared attribute checking applies to external and internal writes");
    const undeclared = Object.keys(object).filter((key) => key !== "_id" && key !== "_rev" && !Object.hasOwn(type.schema.properties, key));
    if (undeclared.length) {
      this.evidence.measured("undeclared request attributes are rejected", "docs/api/10-managed-objects.md");
      throw new IdmError(400, `Request content includes undeclared attributes: ${JSON.stringify(undeclared)}`);
    }
    const patch = op.request.method === "PATCH" && oldObject ? patchedNames(op.request.body) : undefined;
    if (!op.notified) checkWrite(type, object, patch ?? Object.keys(object), this.evidence);
    const applied: string[] = [];
    if (method === "create") {
      this.evidence.measured("declared defaults apply on create before policy", "docs/api/10-managed-objects.md");
      this.evidence.assumed("defaults apply before create hooks; non-scalar defaults use cloned JSON values");
      for (const [name, config] of Object.entries(type.schema.properties)) {
        if (!Object.hasOwn(object, name) && Object.hasOwn(config, "default")) {
          applied.push(name);
          Object.defineProperty(object, name, { value: structuredClone(config.default) as JsonValue,
            writable: true, enumerable: true, configurable: true });
        }
      }
    }
    if (!patch) for (const [name, config] of Object.entries(type.schema.properties)) {
      if (object[name] !== null || !emptyOnNull(type, name, config, applied.includes(name))) continue;
      this.evidence.measured(POLICY_MEASURED.arrayNullDefault, POLICY_SOURCE);
      this.evidence.assumed(ARRAY_NULL_TIMING);
      object[name] = [];
    }
    this.evidence.measured(`managed ${method} hook order and bindings`);
    const invocation = this.invocation(type, id, op, op.request.method === "PATCH" ? "patch" : method, object, oldObject, object);
    await this.scripts.hook(type, method === "create" ? "onCreate" : "onUpdate", invocation);
    await this.scripts.properties(type, "onValidate", invocation);
    await this.scripts.hook(type, "onValidate", invocation);
    if (op.notified) {
      // `touch` says so: the record's values passed when they were written.
    } else if (this.policy) {
      this.evidence.assumed("caller-supplied policy evaluator");
      try { await this.policy({ object, schema: type.schema, request: op.request, internal: op.internal }); }
      catch (error) {
        const fatal = emulationFailure(error);
        if (fatal) throw new EmulationFailure(fatal);
        if (error instanceof HostCallError) throw new IdmError(error.code, error.message, error.detail);
        throw error;
      }
    } else this.judge(type, id, op, object, oldObject, method === "create" && !this.records.has(this.key(type, id)), applied);
    for (const [name, config] of Object.entries(type.schema.properties)) {
      if (relationship(config) !== "many" || object[name] !== null) continue;
      if (method === "create") this.evidence.measured("a null on a has-many relationship is refused after policy", "docs/api/10-managed-objects.md");
      else this.evidence.assumed("an update refuses a null on a has-many relationship as a create does");
      throw new IdmError(400, `Relationship collection cannot be null: ${name}`);
    }
    this.evidence.measured("property onStore always replaces the property including absent and undefined values");
    await this.scripts.properties(type, "onStore", invocation);
    await this.scripts.hook(type, "onStore", invocation);
    const from = op.notified ? op.request.body as Document : patch ? oldObject : null;
    checkWrite(type, object, from ? Object.keys(object).filter((name) => !isDeepStrictEqual(object[name], from[name])) : Object.keys(object), this.evidence);
    return object;
  }

  /** Refuses a write as the type's own policies do. */
  private judge(type: ManagedType, id: string, op: Operation, object: Document, oldObject: Document | null, creating: boolean, applied: string[]): void {
    const patching = op.request.method === "PATCH" && oldObject !== null;
    const verdict = implicitPolicy(type, object, {
      creating,
      applied,
      ...(patching ? { patchedFrom: oldObject, operations: op.request.body } : {}),
      kept: patching ? [] : Object.keys(this.keptValues(type, object, this.records.get(this.key(type, id)), op)),
      usernameTaken: (name, value) => this.taken(type, id, name, value),
    });
    if (verdict.kind === "fault") missing(this.evidence, `implicit policy: ${verdict.reason}`, verdict.id);
    for (const behavior of verdict.measured) this.evidence.measured(behavior, POLICY_SOURCE);
    for (const behavior of verdict.assumed) this.evidence.assumed(behavior);
    if (verdict.kind === "refuse") throw new IdmError(403, "Policy validation failed", policyRefusalDetail(verdict.failed), undefined, true);
    this.evidence.assumed(ASSUMED_POLICY);
  }

  /** The stored values a PUT that leaves them out does not drop. An IDM script's `openidm.update` drops a private one. */
  private keptValues(type: ManagedType, object: Document, stored: Document | undefined, op: Operation): Document {
    const kept: Document = {};
    if (!stored) return kept;
    for (const [name, config] of Object.entries(type.schema.properties)) {
      if (Object.hasOwn(object, name) || stored[name] === undefined || !keptByPut(config, this.lane(op))) continue;
      this.evidence.measured("a PUT keeps an omitted virtual property, and an omitted private one unless an IDM script sent it", "docs/api/10-managed-objects.md");
      setOwn(kept, name, structuredClone(stored[name]) as JsonValue);
    }
    return kept;
  }

  /** Whether another record of the type holds `value` in `name`; undefined where only spaces or a Unicode form differ. */
  private taken(type: ManagedType, id: string, name: string, value: string): boolean | undefined {
    const fold = (text: string) => text.toLowerCase();
    const loose = (text: string) => fold(text.normalize("NFKC")).replace(/\s+/g, " ").trim();
    let close = false;
    for (const [key, record] of this.records) {
      const other = record[name];
      if (!key.startsWith(`managed/${type.name}/`) || key === this.key(type, id) || typeof other !== "string") continue;
      if (fold(other) === fold(value)) return true;
      close ||= loose(other) === loose(value);
    }
    return !close ? false : spellingKnown(type.name, name) ? true : undefined;
  }

  /** Judges a value no record holds yet by the property's policies, as AM has IDM do for a validated username. */
  judgeNewValue(type: ManagedType, name: string, value: string | null): ValueVerdict {
    if (this.policy) return { kind: "fault", reason: "the caller's PolicyEvaluator judges whole writes, not one value" };
    return judgeValue(type, name, value, (property, text) => this.taken(type, "", property, text));
  }

  /** Faults when another record took a `valid-username` value after this write's policy let it through. */
  private checkClaims(type: ManagedType, id: string, object: Document, before?: Document): void {
    if (this.policy) return;
    for (const [name, config] of Object.entries(type.schema.properties)) {
      const value = object[name];
      if (typeof value !== "string" || value === "" || value === before?.[name]) continue;
      const unique = Array.isArray(config.policies) && config.policies.some((one) => isDocument(one) && one.policyId === "valid-username");
      if (unique && this.taken(type, id, name, value) !== false) {
        missing(this.evidence, `valid-username ${type.name}.${name}: another record took the name after this write's policy passed (two writes at once, or an onStore script)`);
      }
    }
  }

  /** A record holds no relationship: links are kept apart. What a write sends for a computed property is dropped too. */
  private dropLinks(type: ManagedType, object: Document, stored?: Document): void {
    for (const [name, config] of Object.entries(type.schema.properties)) {
      if (computed(type, config)) {
        if (stored && Object.hasOwn(stored, name)) setOwn(object, name, structuredClone(stored[name]) as JsonValue);
        else delete object[name];
      }
      if (relationship(config)) delete object[name];
    }
  }

  private async create(type: ManagedType, id: string, op: Operation): Promise<Reply> {
    const object = await this.prepare(type, id, op, null, "create");
    if (this.records.has(this.key(type, id))) throw this.exists();
    return this.commitCreate(type, id, op, object);
  }

  private async commitCreate(type: ManagedType, id: string, op: Operation, object: Document): Promise<Reply> {
    if (["alpha_user", "bravo_user"].includes(type.name) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      this.evidence.measured("alpha_user and bravo_user ids require UUID syntax", "orchestrator p21, 2026-11-02; docs/api/10-managed-objects.md");
      this.evidence.assumed("invalid user id diagnostic substitutes realm placeholder and omits unmeasured suffix");
      throw new IdmError(400, `Invalid Attribute Syntax: Entry "fr-idm-uuid=${id},ou=user,o=<realm>,o=root,ou=identities" contains a value "${id}"`);
    }
    this.evidence.measured("server-assigned managed ids are UUIDs", "docs/api/10-managed-objects.md");
    this.evidence.assumed("revisions are monotonic decimal strings starting at zero");
    this.evidence.assumed("recreated records restart revision at 0");
    this.checkClaims(type, id, object);
    this.sync.check(type.name, "create");
    const key = this.key(type, id);
    const plan = this.planned(type, key, object, {});
    const sent = namedRelations(type, Object.keys(object));
    this.dropLinks(type, object);
    storeDates(type, object, this.evidence);
    this.encodePassword(type, object);
    const injected = new Set<string>();
    const record = this.materialize(type, { ...object, _id: id, _rev: "0" }, injected);
    const selectors = fields(op.request.query?._fields);
    this.projectVisible(type, this.attachPlanned(plan, structuredClone(record), this.selected(type, selectors)), selectors, op); // Faults before the record is stored.
    this.records.set(key, structuredClone(record));
    const { added, touched } = this.relink(type, plan);
    this.recompute(type, key, record);
    this.records.set(key, structuredClone(record));
    this.remember(key, record, injected);
    if (touched.length > 0) this.evidence.assumed("a create that makes links passes its values on through notifyRelationships as an update does");
    await this.spread(key, touched, [...this.changed(undefined, record).filter((name) => !empty(record[name])), ...touched.map(({ by }) => by.name)], op);
    const posted = this.attach(key, structuredClone(record), sent, added);
    await this.afterWrite(type, id, op, posted, null, "create", record);
    return { status: 201, body: this.projectVisible(type, this.attach(key, posted, this.selected(type, selectors)), selectors, op) };
  }

  /** The policy takes a user whose body has another `_id` for another user, and its `userName` for a name in use. */
  private keepsId(type: ManagedType, id: string, op: Operation, body: Document): void {
    if (typeof body._id !== "string" || body._id === id) return;
    if (!/^(alpha|bravo)_user$/.test(type.name)) {
      this.evidence.assumed("another _id in the body of a PUT is ignored, which was measured of a user only, and refused there");
      return;
    }
    if (body.userName !== this.stored(type, id).userName) missing(this.evidence, `a PUT of ${this.key(type, id)} with another _id in its body and another userName`);
    if (op.internal) this.evidence.assumed("so is a script's openidm.update with another _id");
    const { policies } = type.schema.properties.userName as Document | undefined ?? {};
    if (!Array.isArray(policies) || !policies.some((one) => isDocument(one) && one.policyId === "valid-username"))
      this.evidence.assumed("so is one of a type whose userName has no valid-username policy");
    this.evidence.measured("a PUT of a user with another _id in its body is refused as a userName in use, whether or not it changes another property", "docs/api/10-managed-objects.md (A managed record creates with PUT, 2026-12-27)");
    throw new IdmError(403, "Policy validation failed", policyRefusalDetail([{ property: "userName", policyRequirements: [{ policyRequirement: "VALID_USERNAME" }] }]), undefined, true);
  }
  /** A user's and an organization's `_id` is the name of its directory entry, which a PUT that leaves `_id` out would remove. */
  private keepsName(type: ManagedType, id: string, op: Operation, body: Document): void {
    const [, realm, kind] = /^(alpha|bravo)_(user|organization)$/.exec(type.name) ?? [];
    if (typeof body._id === "string") return this.keepsId(type, id, op, body);
    if (body._id !== undefined && (body._id !== null || kind !== "user" || op.internal)) this.evidence.assumed("a null _id, or one that is not a string, is one left out, as a null one is in a PUT of a user");
    if (!realm || !kind) {
      if (!/^(alpha|bravo)_role$/.test(type.name)) this.evidence.assumed("a PUT that changes a record and has no _id in its body is taken, as a role's is; a user's and an organization's is refused");
      return;
    }
    this.evidence.measured("a PUT that changes a user or an organization and has no _id in its body is refused", "docs/api/10-managed-objects.md (A repeat PUT, 2026-12-27)");
    this.evidence.assumed("that refusal comes after the write's hooks and policy");
    const name = kind === "user" ? "fr-idm-uuid" : "uid";
    throw new IdmError(400, `Not Allowed on RDN: Entry ${name}=${id},ou=${kind},o=${realm},o=root,ou=identities cannot be modified because the change to attribute ${name} would have removed a value used in the RDN`, undefined, undefined, true);
  }

  /** An update that names no revision (`*` is any) is tried again on the record another write left; one that names one is refused. */
  private async update(type: ManagedType, id: string, op: Operation, skipRead: boolean): Promise<Reply> {
    for (let attempts = 1; ; attempts++) {
      const reply = await this.attempt(type, id, op, skipRead);
      if (reply) return reply;
      if (!op.notified && ![undefined, "*"].includes(revision(op.request))) {
        this.evidence.assumed("concurrent writes are checked again after hooks");
        throw new IdmError(412, "Revision mismatch");
      }
      if (attempts === MAX_ATTEMPTS) missing(this.evidence, `a ${op.request.method} of ${this.key(type, id)} that found the record changed on each of ${attempts} attempts; a hook that writes the record it runs for does that`);
      if (op.request.method === "PATCH") this.evidence.measured("a PATCH without a revision is applied again, onUpdate included, when another write changed the record first", "docs/api/10-managed-objects.md");
      else this.evidence.assumed("a PUT without a revision runs its hooks again when another write changed the record first (that each answers 200 and the last one wins was measured)");
      this.evidence.assumed("an update applied again runs its read hooks again too");
    }
  }

  /** One attempt at an update; undefined when another write changed the record, or a link this one names, meanwhile. */
  private async attempt(type: ManagedType, id: string, op: Operation, skipRead: boolean): Promise<Reply | undefined> {
    const key = this.key(type, id);
    const original = this.records.get(key);
    const stored = this.stored(type, id);
    const selectors = fields(op.request.query?._fields);
    const patching = op.request.method === "PATCH";
    // The content of the update AIC runs itself is the record as it stands, _id and _rev included.
    if (op.notified) op = { ...op, request: { ...op.request, body: this.attach(key, structuredClone(stored), relations(type).filter((one) => one.byDefault)) } };
    if (!skipRead && !patching && !op.notified && revision(op.request) === "*") {
      this.evidence.measured("a PUT with If-Match: * runs no read hook", RELATIONSHIPS);
      skipRead = true;
    }
    const answered = (of: readonly Relation[]): Reply =>
      ({ status: 200, body: this.projectVisible(type, this.attach(key, stored, of), selectors, op) });
    if (!patching && !op.notified && isDocument(op.request.body) && [undefined, "*", stored._rev].includes(revision(op.request))) {
      const named = namedRelations(type, Object.keys(op.request.body));
      if (this.equalContent(type, key, op, stored, this.attach(key, {}, named))) {
        this.keepsId(type, id, op, op.request.body);
        this.evidence.measured("a PUT whose content is what the record holds runs no hook but the onCreate of one without If-Match, and leaves _rev as it was", RELATIONSHIPS);
        if (named.length > 0 || Object.hasOwn(op.request.body, "_rev") || type.onRetrieve !== undefined) this.evidence.assumed("so does one that names a relationship or its own _rev, and no onRetrieve runs");
        if (this.wide(type)) this.evidence.assumed("a PUT to an explicitly mapped type compares its content without nulls and empty lists");
        return answered(this.selected(type, selectors));
      }
    }
    if (op.notified) this.evidence.assumed("a notified record's read hooks run once: one more read was logged on the tenant than its known steps account for");
    if (!skipRead) {
      this.evidence.assumed("update pre-read and retrieval hooks run before revision validation, including stale revisions");
      await this.retrieve(type, id, op, true, []);
      this.evidence.measured("write pre-read mutations are discarded");
      if (this.records.get(key) !== original) return undefined;
    }
    this.checkRevision(stored, op.request);
    const named = op.notified ? [] : namedRelations(type, patching ? patchedNames(op.request.body) : Object.keys(document(op.request.body)));
    const loading = named.length > 0 ? named : relations(type).filter((one) => one.byDefault);
    if (relations(type).length > 0) {
      this.evidence.measured("an update's hooks see the relationships it names, or the returnByDefault ones when it names none", RELATIONSHIPS);
      if (!patching && named.length === 0) this.evidence.assumed("the oldObject of a PUT that names no relationship holds the returnByDefault ones");
    }
    const loaded = this.attach(key, {}, loading);
    const before = this.edges(key, loading);
    if (op.notified && loading.length > 0) this.evidence.measured("a notified record's onUpdate sees its returnByDefault relationships in object and not in oldObject", RELATIONSHIPS);
    const oldObject: Document = op.notified ? structuredClone(stored) : { ...stored, ...loaded };
    if (patching) {
      // AIC drops it, yet counts all but an empty list as a change (docs/api/10-managed-objects.md).
      for (const name of patchedNames(op.request.body)) if (Object.hasOwn(type.schema.properties, name) && Object.hasOwn(type.schema.properties[name]!, "queryConfig")) {
        missing(this.evidence, `property behavior queryConfig: ${type.name}/${name}: a PATCH of a property AIC computes is not modelled`);
      }
      for (const one of named) checkRelationship(type.schema.properties[one.name]!, `${type.name}/${one.name}`, this.evidence);
      for (const one of Array.isArray(op.request.body) ? op.request.body : []) {
        if (!isDocument(one) || one.operation !== "remove" || one.value !== undefined && one.value !== null) continue;
        const [name = "", ...rest] = pointerParts(String(one.field ?? ""));
        if (rest.length > 0 || relation(type, name)?.kind !== "many") continue;
        if (Array.isArray(loaded[name]) && loaded[name].length > 0) this.evidence.assumed("a PATCH remove without a value of a has-many relationship that holds links is refused as one that holds none is");
        else this.evidence.measured("a PATCH remove of an unset has-many relationship is refused", "docs/api/10-managed-objects.md");
        throw new IdmError(400, "Invalid value format for relationship array");
      }
      const patched = this.patch(type, oldObject, op);
      for (const one of named) if (unsetRelationship(one.kind, patched[one.name])) checkUnset(type, one.name, patched[one.name]!, this.evidence);
      if (isDeepStrictEqual(oldObject, patched)) {
        // Operations that cancel out are judged by what they leave, not by what they passed through.
        if (!this.policy) this.judge(type, id, op, patched, oldObject, false, []);
        this.encodePassword(type, patched, oldObject);
        this.evidence.measured("no-change PATCH only runs read hooks");
        return answered(this.selected(type, selectors));
      }
    }
    const object = await this.prepare(type, id, op, oldObject, "update");
    if (this.records.get(key) !== original) return undefined;
    if (!patching && !op.notified) this.keepsName(type, id, op, document(op.request.body));
    this.evidence.assumed("revisions are monotonic decimal strings starting at zero");
    this.checkClaims(type, id, object, oldObject);
    this.sync.check(type.name, "update", op.notified);
    const plan = this.planned(type, key, object, loaded);
    if (op.notified && plan.changes.length > 0) missing(this.evidence, `a notified record whose own onUpdate changes one of its links: ${key}`, "idm-relationship/write");
    // A link another write made or took since would be undone by this one, whose list does not know of it.
    if (plan.changes.length > 0 && !isDeepStrictEqual(before, this.edges(key, loading))) return undefined;
    if (!patching) for (const [name, value] of Object.entries(this.keptValues(type, object, stored, op))) setOwn(object, name, value as JsonValue);
    const held = namedRelations(type, Object.keys(object));
    this.dropLinks(type, object, stored);
    storeDates(type, object, this.evidence, stored);
    this.encodePassword(type, object, oldObject);
    const injected = new Set<string>();
    const record = this.materialize(type, { ...object, _id: id, _rev: stored._rev ?? "0" }, injected);
    const shown: Shown = { named: named.length > 0, changedByPatch: patching };
    const answer = selectors.length > 0 ? this.selected(type, selectors) : loading;
    this.projectVisible(type, this.attachPlanned(plan, structuredClone(record), answer), selectors, op, shown); // Faults before the record is stored.
    // Before `recompute`, which reads the record back where a path leads to itself.
    this.records.set(key, structuredClone(record));
    const { added, touched, moved } = this.relink(type, plan);
    this.recompute(type, key, record);
    if (moved || !isDeepStrictEqual(record, stored)) record._rev = String(Number(stored._rev) + 1);
    this.records.set(key, structuredClone(record));
    this.remember(key, record, injected, patching ? op.request.body ?? [] : undefined);
    // Whoever notified this record goes on from what it changed (`reach`).
    if (!op.notified) await this.spread(key, touched, [...new Set([...this.changed(stored, record), ...touched.map(({ by }) => by.name)])], op);
    const posted = this.attach(key, structuredClone(record), held, added);
    await this.afterWrite(type, id, op, posted, oldObject, "update", record);
    this.evidence.assumed("managed update and patch return the stored object with status 200");
    return { status: 200, body: this.projectVisible(type, this.attach(key, posted, answer), selectors, op, shown) };
  }

  /** The ids and versions of the links under the given relationships. */
  private edges(record: string, of: readonly Relation[]): string[][] {
    return of.map((one) => this.links.from(record, one.name).map((link) => `${link.edge.id} ${link.edge.rev}`));
  }

  /** Whether a PUT sends what the record already holds, counting what AIC keeps or drops of its own accord. */
  private equalContent(type: ManagedType, key: string, op: Operation, stored: Document, loaded: Document): boolean {
    const content = document(op.request.body);
    for (const one of namedRelations(type, Object.keys(content))) {
      const value = content[one.name]!;
      if (isDeepStrictEqual(value, loaded[one.name])) continue;
      // A value of the wrong shape is policy's to refuse.
      if (value === null || (one.kind === "many" ? !Array.isArray(value) || value.length === 0 : !isDocument(value))) return false;
      let change: Change;
      try { change = compare(one, this.links.from(key, one.name), value, this.known()); } catch (error) {
        if (error instanceof IdmError) return false;
        throw error;
      }
      if (changes(change)) return false;
    }
    const wide = this.wide(type);
    const plain = (record: Document): Document => Object.fromEntries(Object.entries(record).filter(([name, value]) =>
      name !== "_id" && name !== "_rev" && !relation(type, name) && !computed(type, type.schema.properties[name]) &&
      !(wide && (value === null || Array.isArray(value) && value.length === 0))));
    return isDeepStrictEqual(plain({ ...content, ...this.keptValues(type, content, stored, op) }), plain(stored));
  }

  private async afterWrite(type: ManagedType, id: string, op: Operation, record: Document, oldObject: Document | null, method: "create" | "update", stored: Document): Promise<void> {
    const invocation = this.invocation(type, id, op, op.request.method === "PATCH" ? "patch" : method, record, oldObject, record);
    this.evidence.assumed("post-hook mutations affect responses only");
    try {
      await this.scripts.hook(type, method === "create" ? "postCreate" : "postUpdate", invocation);
      await this.synced(type, id, stored, method, invocation);
    } catch (error) {
      this.evidence.assumed("post-hook failure after commit keeps the write");
      throw error;
    }
  }

  /** Runs the type's sync mappings for a committed write, then its `onSync`, which is the only script told of a failure. */
  private async synced(type: ManagedType, id: string, record: Document, method: "create" | "update" | "delete", invocation: Invocation): Promise<void> {
    this.evidence.assumed("implicit sync runs between the post hook and onSync");
    const syncResults = await this.sync.notify(type.name, id, record, method);
    await this.scripts.hook(type, "onSync", { ...invocation, object: null, syncResults });
  }

  private async delete(type: ManagedType, id: string, op: Operation): Promise<Reply> {
    const key = this.key(type, id);
    const stored = this.stored(type, id);
    const all = relations(type);
    const object = this.attach(key, structuredClone(stored), all);
    if (all.length > 0) this.evidence.measured("a delete's hooks see every relationship of the record", RELATIONSHIPS);
    this.checkRevision(object, op.request);
    if (/^(?:alpha|bravo)_role$/.test(type.name) && this.links.from(key, "members").length > 0) {
      this.evidence.measured("deleting a role that a user holds is a 409", "docs/api/10-managed-objects.md");
      this.evidence.assumed("that 409 comes before the role's onDelete");
      throw new IdmError(409, "Cannot delete a role that is currently granted");
    }
    this.evidence.measured("managed delete hook order; postDelete and onSync object is null");
    const original = this.records.get(key);
    const invocation = this.invocation(type, id, op, "delete", object, object, null);
    await this.scripts.hook(type, "onDelete", invocation);
    if (this.records.get(key) !== original) {
      this.evidence.assumed("concurrent writes are checked again after hooks");
      throw new IdmError(412, "Revision mismatch");
    }
    this.projectVisible(type, object, fields(op.request.query?._fields), op); // Faults before the record goes.
    this.sync.check(type.name, "delete");
    this.records.delete(key);
    const touched: Touched[] = [];
    for (const { field, link } of this.links.naming(key)) {
      this.links.remove(link);
      const by = field === null ? undefined : relation(type, field);
      if (!by) continue;
      touched.push({ by, link });
      for (const holder of this.holders(type, key, by.name, link)) if (holder !== key) this.moveRevision(holder);
    }
    if (touched.length > 0) this.evidence.measured("deleting a record removes its links and notifies the other ends as an unlink does", RELATIONSHIPS);
    this.materialized.delete(key);
    await this.spread(key, touched, [], op);
    this.evidence.assumed("post-hook mutations affect responses only");
    try {
      await this.scripts.hook(type, "postDelete", { ...invocation, object: null });
      await this.synced(type, id, stored, "delete", invocation);
    } catch (error) {
      this.evidence.assumed("post-hook failure after commit keeps the write");
      throw error;
    }
    return { status: 200, body: this.projectVisible(type, object, fields(op.request.query?._fields), op) };
  }

  /** `managed/<type>/<id>/<relationship>[/<link id>]`. */
  async relationshipRoute(type: ManagedType, id: string, name: string, edge: string | undefined, op: Operation): Promise<Reply> {
    const { request } = op;
    const { method } = request;
    const key = this.key(type, id);
    const query = request.query ?? {};
    const selectors = fields(query._fields);
    const at = `${type.name}/${name}`;
    this.evidence.measured("a relationship property is a resource of its own: its links are read, queried, created, patched and deleted there", RELATIONSHIPS);
    const by = relation(type, name);
    if (!by) throw new IdmError(404, `Resource '${key}/${name}' not found`, undefined, undefined, true);
    checkRelationship(type.schema.properties[name]!, at, this.evidence);
    if (![undefined, "*"].includes(revision(request))) missing(this.evidence, `managed relationship: ${at}: a revision on a link's own route`, "idm-relationship/route");
    if (by.kind === "one" && edge !== undefined) missing(this.evidence, `managed relationship: ${at}: a link id below a has-one relationship`, "idm-relationship/route");
    const action = query._action;
    if (action !== undefined && (method !== "POST" || action !== "create")) missing(this.evidence, `managed relationship: ${at}: the action ${String(action)}`, "idm-relationship/route");
    const collection = by.kind === "many" && edge === undefined;
    const gone = (one: string | undefined): IdmError => new IdmError(404, one === undefined ? "Not Found" :
      `No Such Entry: The search base entry 'uid=${one},ou=relationships,dc=openidm,dc=example,dc=com' does not exist`, undefined, undefined, true);
    const find = (): Link => {
      const link = this.linked(key, by).find((one) => edge === undefined || one.edge.id === edge);
      if (!link) throw gone(edge);
      return link;
    };
    const refuse = (message: string): IdmError => new IdmError(400, message);
    if (method === "GET") {
      if (query._queryId !== undefined || query._queryExpression !== undefined) missing(this.evidence, `managed relationship: ${at}: a query without a _queryFilter`, "idm-relationship/route");
      if (query._queryFilter !== undefined) {
        if (!collection) throw new IdmError(501, "Not Implemented");
        return { status: 200, body: this.queryLinks(type, key, by, op) };
      }
      if (collection) throw refuse("The resource collection cannot be read");
      return { status: 200, body: this.ownShape(find(), selectors, op) };
    }
    const committed = async (link: Link, left?: Link): Promise<Document> => {
      const touched = left ? [{ by, link: left }, { by, link }] : [{ by, link }];
      for (const holder of new Set(touched.flatMap((one) => this.holders(type, key, name, one.link)))) this.moveRevision(holder);
      let changed: string[] = [];
      if (by.notifySelf) {
        this.evidence.measured("a write to a link's own route updates the record it is below only where the property has notifySelf: true", RELATIONSHIPS);
        const own = await this.touch(key, op);
        if (own) changed = [...new Set([...own, name])];
      } else this.evidence.measured("a write to a link's own route leaves the record it is below alone where the property has no notifySelf", RELATIONSHIPS);
      await this.spread(key, touched, changed, op);
      return this.ownShape(link, selectors, op);
    };
    if (method === "POST" || method === "PUT") {
      if (method === "POST" && edge !== undefined) missing(this.evidence, `managed relationship: ${at}: a POST to one link`, "idm-relationship/route");
      if (method === "PUT") {
        if (revision(request) !== undefined) missing(this.evidence, `managed relationship: ${at}: an update of a link (PATCH was measured)`, "idm-relationship/route");
        if (by.kind === "one") throw refuse("The resource instance does not support create");
        if (collection) missing(this.evidence, `managed relationship: ${at}: a PUT of the collection`, "idm-relationship/route");
        this.evidence.measured("a PUT of a link makes a new one, whose id is not the one in the path", RELATIONSHIPS);
      }
      this.stored(type, id);
      const body = document(request.body);
      if (typeof body._ref !== "string" && typeof body._refResourceCollection === "string" && typeof body._refResourceId === "string") {
        body._ref = `${body._refResourceCollection}/${body._refResourceId}`;
      }
      if (typeof body._ref !== "string") {
        throw new IdmError(400, `The referenced relationship '${spaced(body)}', is invalid. A relationship reference must have the keys _refResourceId and _refResourceCollection defined. Alternatively you can reference a relationship by defining just the _ref key.`, undefined, undefined, true);
      }
      const item = wanted(by, body, this.known());
      if (item.far === key) missing(this.evidence, `managed relationship: ${at}: a link from ${key} to itself`, "idm-relationship/write");
      this.checkProperties(by, item.properties);
      const current = this.links.from(key, by.name);
      if (by.kind === "one" && current.length > 0) {
        missing(this.evidence, `managed relationship: ${at}: a create on a has-one relationship that holds a link. AIC answers 201 and goes on reading the old link; PATCH the record instead`, "idm-relationship/route");
      }
      if (current.some((link) => link.far === item.far)) {
        if (!by.notifySelf && isInternalRole(item.far) && this.mapped(type, name)) {
          if (method === "PUT") missing(this.evidence, `managed relationship: ${at}: a PUT of a second link to ${item.far}`, "idm-relationship/route");
          this.evidence.measured("a second link to one internal role is refused on a mapped relationship's own route", INTERNAL_ROLES);
          throw new IdmError(412, `Managed object '${key}' has already been assigned relationship '${item.far}'.`, undefined, undefined, true);
        }
        this.evidence.measured("a second link to one record is refused on the link's own route where the property has notifySelf, and made where it has not", RELATIONSHIPS);
        if (by.notifySelf && method === "PUT") throw gone(edge);
        if (by.notifySelf) throw new IdmError(412, `Managed object '${key}' has already been assigned relationship '${item.far}'.`, undefined, undefined, true);
      }
      this.checkFree({ relation: by, removed: [], added: [item], edited: [] });
      this.farShape(item.far, selectors, op); // Faults before the link is made.
      return { status: 201, body: await committed(this.links.add(by, key, item.far, item.properties ?? {})) };
    }
    if (collection) throw refuse(`The resource collection cannot be ${method === "PATCH" ? "patched" : "deleted"}`);
    if (method === "DELETE") {
      const link = find();
      this.farShape(link.far, selectors, op); // Faults before the link goes.
      this.links.remove(link);
      return { status: 200, body: await committed(link) };
    }
    const link = find();
    for (const field of patchedNames(request.body)) if (field !== "_ref" && field !== "_refProperties") {
      missing(this.evidence, `managed relationship: ${at}: a PATCH of a link's ${field}`, "idm-relationship/route");
    }
    const patched = applyPatch(reference(link), request.body, this.evidence);
    const item = wanted(by, patched, this.known());
    this.checkProperties(by, item.properties);
    const properties = item.properties ?? {};
    this.farShape(item.far, selectors, op); // Faults before the link changes.
    if (item.far === link.far && isDeepStrictEqual(properties, link.edge.properties)) {
      this.evidence.assumed("a PATCH that leaves a link as it was notifies nobody");
      return { status: 200, body: this.ownShape(link, selectors, op) };
    }
    if (item.far !== link.far) {
      if (item.far === key) missing(this.evidence, `managed relationship: ${at}: a link from ${key} to itself`, "idm-relationship/write");
      if (this.links.from(key, name).some((one) => one.far === item.far)) {
        this.evidence.measured("a PATCH that points a link at a record the list already holds is refused", RELATIONSHIPS);
        throw new IdmError(412, `Managed object '${key}' has already been assigned relationship '${item.far}'.`, undefined, undefined, true);
      }
      this.checkFree({ relation: by, removed: [link], added: [item], edited: [] });
      const left = { ...link };
      this.evidence.assumed("a PATCH that points a link at another record notifies both records");
      return { status: 200, body: await committed(this.links.retarget(link, item.far, properties), left) };
    }
    this.links.edit(link, properties);
    return { status: 200, body: await committed(link) };
  }

  /** Refuses a `_refProperties` value of another type than its schema declares, where policy has not. */
  private checkProperties(by: Relation, properties: Document | undefined): void {
    for (const name of mistyped(by, properties)) missing(this.evidence, `managed relationship: ${by.type.name}/${by.name}: a _refProperties/${name} of the wrong type on a link's own route`, "idm-relationship/route");
  }

  /** A link as its own route returns it. Any `_fields` adds `_refResourceRev`; those of the linked record add to it. */
  private ownShape(link: Link, selectors: readonly string[], op: Operation): Document {
    const { _id, _rev, _ref, _refProperties, ...ids } = reference(link, true) as Record<string, JsonValue>;
    const far = this.farShape(link.far, selectors, op);
    if (!far) return { _id: _id!, _rev: _rev!, _ref: _ref!, ...ids, _refProperties: _refProperties! };
    return { _id: _id!, _rev: _rev!, ...ids, ...far, _ref: _ref!, _refProperties: _refProperties! };
  }

  /** What `_fields` adds of the linked record to a link's own shape. */
  private farShape(record: string, selectors: readonly string[], op: Operation): Document | undefined {
    const far = selectors.length > 0 ? this.far(record, op, true) : undefined;
    if (!far) return undefined;
    this.evidence.measured("_fields on a link's own route adds _refResourceRev and the linked record's fields that it names", RELATIONSHIPS);
    const picked: Document = {}, undecided = selectors.map((one) => pointerParts(one)[0]!).find((name) => far.undecided.has(name));
    if (undecided !== undefined) missing(this.evidence, `_fields naming the virtual property or relationship ${undecided} of a linked record`, "idm-relationship/read");
    for (const name of selectors.includes("*") ? Object.keys(far.fields) : selectors.map((one) => one.replace(/^\//, ""))) {
      if (name !== "_id" && name !== "_rev" && Object.hasOwn(far.fields, name)) setOwn(picked, name, far.fields[name] as JsonValue);
    }
    return { _refResourceRev: far.fields._rev ?? null, ...picked };
  }

  private queryLinks(type: ManagedType, key: string, by: Relation, op: Operation): Document {
    const query = op.request.query ?? {};
    const at = `${type.name}/${by.name}`;
    const classified = classifyFilter(query._queryFilter);
    if ("error" in classified) missing(this.evidence, `_queryFilter on ${at} the emulator cannot decide: ${JSON.stringify(query._queryFilter)}`, "openidm-query-filter");
    const { filter } = classified;
    if (query._sortKeys !== undefined) missing(this.evidence, `a sorted query of ${at}: on the tenant one did not sort`, "openidm-query-filter");
    const own = ["_ref", "_refResourceId", "_refResourceCollection"];
    const names = filterFields(filter).map((field) => pointerParts(field).join("/"));
    const far = names.filter((name) => !own.includes(name));
    const storage = this.linkStorage(type.name, by.name);
    const mapped = storage === "reference" || storage === "reverse";
    if (storage === "unknown" && names.some((name) => name !== "_refResourceId")) {
      missing(this.evidence, `a query of ${at} that filters by ${names.join(", ")}: AIC finds the link where config/repo.ds maps the relationship and nothing where it does not, and no repo was supplied`, "openidm-query-filter");
    }
    if (far.length > 0 && mapped && (far.length < names.length || by.targets.length !== 1)) {
      missing(this.evidence, `a query of ${at} that filters by ${far.join(", ")} beside a reference key, or of links to several types`, "openidm-query-filter");
    }
    if (!mapped && names.some((name) => name !== "_refResourceId")) {
      if (!positive(filter)) missing(this.evidence, `a query of ${at} that negates a filter by something other than _refResourceId`, "openidm-query-filter");
      if (names.includes("_refResourceCollection")) this.evidence.assumed("a filter by _refResourceCollection on a generic relationship matches nothing, as one by _ref does");
      this.evidence.measured("a query of a generic relationship's links matches on _refResourceId alone", "docs/api/10-managed-objects.md (Querying a relationship collection)");
    }
    const toRole = far.length > 0 && mapped && by.targets[0]!.path === INTERNAL_ROLE;
    if (toRole && names.some((name) => name !== "name")) missing(this.evidence, `a query of ${at} that filters by ${names.join(", ")} of an internal role (name was measured)`, "openidm-query-filter");
    const farType = far.length > 0 && mapped && !toRole ? this.typeOf(by.targets[0]!.path.slice("managed/".length)) : undefined;
    if (farType) this.refusePrivateFilter(farType, filter);
    const policy = stringPolicy(farType?.name ?? at, this.evidence, (field) => farType ? this.jsonStored(farType.name, field) : false);
    const rows = this.linked(key, by).filter((link) => matchesFilter(filter, toRole ? this.role(link.far) : farType ? this.queried(link.far, this.records.get(link.far)!) :
      mapped ? reference(link) : { _refResourceId: idOf(link.far) }, policy));
    const { page, cookie } = this.page(rows, `${key}/${by.name}`, query);
    const total = query._totalPagedResultsPolicy;
    const counted = total !== undefined && total !== "NONE";
    if (counted) {
      if (total !== "EXACT" || integer(query._pageSize, 0) === 0) missing(this.evidence, `_totalPagedResultsPolicy=${String(total)} on ${at} without a page size`, "idm-relationship/route");
      this.evidence.measured("an EXACT count of a relationship's links comes back as an ESTIMATE", RELATIONSHIPS);
      this.evidence.assumed("the estimate is the true count");
    }
    const result: Document = { result: page.map((link) => this.ownShape(link, fields(query._fields), op)), resultCount: page.length, pagedResultsCookie: cookie,
      totalPagedResultsPolicy: counted ? "ESTIMATE" : "NONE", totalPagedResults: counted ? rows.length : -1 };
    if (!op.internal) result.remainingPagedResults = -1;
    return result;
  }

  private async action(type: ManagedType, id: string | undefined, op: Operation): Promise<Reply> {
    if (id === undefined) {
      const name = op.request.query?._action;
      if (["patch", "triggerSyncCheck", "updateLastSync"].includes(String(name))) missing(this.evidence, `managed collection action: ${String(name)}`);
      this.evidence.measured("unknown managed collection action rejection");
      throw new IdmError(400, "Expecting String containing one of: patch triggerSyncCheck updateLastSync");
    }
    const name = op.request.query?._action;
    const script = typeof name === "string" ? own(type.actions, name) : undefined;
    if (!script && !op.internal && (name === "bind" || name === "unbind")) {
      this.evidence.measured("bind and unbind are not actions of a managed record", "docs/api/19-config-access.md (An end user's token, 2026-12-27)");
      throw new IdmError(400, `Action ${name} is not supported.`);
    }
    if (!script) missing(this.evidence, `managed object action: ${String(name)}`);
    const object = await this.read(type, id, op);
    this.evidence.measured("object action reads twice and discards script completion");
    this.evidence.assumed("custom action receives object, request, context and resourceName");
    const invocation = this.invocation(type, id, op, "action", object, null, null);
    await this.scripts.evaluate(script, { object, request: invocation.request, context: op.context, resourceName: invocation.resourceName }, "action");
    return { status: 200, body: await this.read(type, id, op) };
  }

  /** Nobody may filter on a `scope: private` property, an IDM script included; sorting by one is accepted. */
  private refusePrivateFilter(type: ManagedType, filter: Filter): void {
    for (const field of filterFields(filter)) {
      const name = pointerParts(field)[0] ?? "";
      // `password pr` answers in a journey (docs/api/25-journey-runtime.md).
      if (!Object.hasOwn(type.schema.properties, name) || !isPrivate(type.schema.properties[name]) || name === "password" && this.wide(type)) continue;
      this.evidence.measured("a filter on a scope: private property is refused in every lane", "docs/api/10-managed-objects.md");
      throw new IdmError(400, "Invalid Query Filter");
    }
  }

  /** One page of a query's rows, and the cookie of the next. */
  private page<T>(rows: readonly T[], scope: string, query: Readonly<Record<string, JsonValue>>): { page: T[]; cookie: string | null } {
    if (query._pagedResultsCookie === null) {
      this.evidence.measured("explicit null paging cookie yields 500", "docs/api/10-managed-objects.md");
      throw new IdmError(500, "/_pagedResultsCookie: Expecting a value");
    }
    const sign = (offset: string): string => createHmac("sha256", this.cookieKey)
      .update(JSON.stringify([scope, query._queryFilter, query._sortKeys, offset])).digest("base64url");
    let offset = integer(query._pagedResultsOffset, 0);
    if (query._pagedResultsCookie !== undefined && query._pagedResultsCookie !== "") {
      if (typeof query._pagedResultsCookie !== "string") throw invalidInput("Invalid paging cookie");
      const parts = query._pagedResultsCookie.split(".");
      const [encoded, signature] = parts;
      if (parts.length !== 2 || !encoded || signature !== sign(encoded)) throw invalidInput("Invalid paging cookie");
      offset = integer(Buffer.from(encoded, "base64url").toString(), 0);
    }
    const size = integer(query._pageSize, 0);
    this.evidence.measured("paging continuation cookies and query envelope", "docs/api/10-managed-objects.md");
    this.evidence.assumed("opaque signed offset cookies re-evaluate the query; concurrent query mutation stability is not modeled");
    this.evidence.assumed("zero page size is unbounded");
    const nextOffset = offset + size;
    const encoded = Buffer.from(String(nextOffset)).toString("base64url");
    const cookie = size > 0 && nextOffset < rows.length ? `${encoded}.${sign(encoded)}` : null;
    return { page: rows.slice(offset, size > 0 ? offset + size : undefined), cookie };
  }

  private async query(type: ManagedType, op: Operation): Promise<Document> {
    const query = op.request.query ?? {};
    const kinds = ["_queryId", "_queryExpression", "_queryFilter"].filter((key) => own(query, key) !== undefined);
    if (kinds.length !== 1) {
      this.evidence.measured("query requires exactly one query selector");
      throw new IdmError(400, "Only one of [_queryId, _queryExpression, _queryFilter] is supported; multiple detected");
    }
    if (query._queryExpression !== undefined) {
      this.evidence.measured("DS query expressions are unsupported");
      throw new IdmError(405, "Query Expressions are not supported when using DS as the repo");
    }
    if (query._queryId !== undefined) missing(this.evidence, `named _queryId: ${String(query._queryId)}`);
    // One grammar for both lanes (src/bindings/rhino/crest-filter.cjs): a catchable 400 only where
    // AIC's rejection is measured or certain; anything else it cannot decide is missing.
    const classified = classifyFilter(query._queryFilter);
    if ("error" in classified) {
      if (classified.error === "parse") {
        this.evidence.measured("CREST filter syntax and documented parse failures", "docs/api/10-managed-objects.md");
        throw new IdmError(400, "A value could not be parsed as a valid query filter");
      }
      if (classified.error === "ne" && !op.internal) {
        this.evidence.measured("ne is refused with an operator-specific 400 over REST", "docs/api/10-managed-objects.md");
        throw new IdmError(400, "unrecognized or unsupported filter operator 'ne'");
      }
      const reason = classified.error === "ne" ? "ne from a script (AIC refuses it; the script-side text is unmeasured)" : classified.reason;
      missing(this.evidence, `_queryFilter the emulator cannot decide: ${JSON.stringify(query._queryFilter) ?? "undefined"}: ${reason}`, "openidm-query-filter");
    }
    this.evidence.measured("CREST filter syntax and documented parse failures", "docs/api/10-managed-objects.md");
    this.evidence.assumed("CREST comparison uses existential array matching");
    const filter = classified.filter;
    this.refusePrivateFilter(type, filter);
    const sorted = fields(query._sortKeys).map((key) => key.replace(/^[+-]/, ""));
    const reached: string[] = [];
    const linked = new Map<string, Relation>();
    for (const field of [...filterFields(filter), ...sorted]) {
      const name = pointerParts(field)[0] ?? "";
      const config = Object.hasOwn(type.schema.properties, name) ? type.schema.properties[name]! : undefined;
      if (relationship(config)) {
        const mapped = this.mapped(type, name);
        if (!mapped && !positive(filter) || sorted.includes(field)) missing(this.evidence, `a query of ${type.name} whose filter negates or sorts by the relationship ${name}`, "openidm-query-filter");
        if (mapped) {
          this.evidence.measured("of a relationship config/repo.ds maps, pr matches the records that have a link, from either end; any other filter on it matches none, and its negation all", "docs/api/10-managed-objects.md (Querying by a relationship, 2026-12-29)");
          if (type.name !== "alpha_user") this.evidence.assumed(`a filter on a relationship of ${type.name} answers as one on a relationship of alpha_user does`);
          linked.set(name, relation(type, name)!);
        } else this.evidence.measured("a filter on a relationship property of the queried type matches nothing", "docs/api/10-managed-objects.md (Querying a relationship collection, 2026-10-31)");
      }
      if (config && computed(type, config) && type.name === "alpha_user" && comparesEqual(filter, field) && !sorted.includes(field)) {
        this.evidence.measured("an eq filter on the _refResourceId of a computed property of alpha_user matches the users whose list holds that record", COMPUTED);
        reached.push(name);
        continue;
      }
      if (config && Object.hasOwn(config, "queryConfig"))
        missing(this.evidence, `property behavior queryConfig: ${type.name}/${name}: a filter or a sort on a property AIC computes was not measured`);
    }
    const policy = stringPolicy(type.name, this.evidence, (field) => this.jsonStored(type.name, field));
    // AIC converts each assertion to its attribute's syntax before reading a record, so a literal
    // it cannot convert is a 400 on an empty collection too (docs/api/10, 2026-11-06).
    const illegal = illegalAssertion(filter, policy);
    if (illegal !== null) {
      this.evidence.measured("a literal a DS integer or time attribute cannot convert is a 400 illegal filter assertion value",
        fieldRule(type.name, illegal.field.slice(1)) === "instant" ? DATES : "docs/api/10-managed-objects.md (E19 live probe, 2026-11-06)");
      this.evidence.measured("of two such literals the 400 names the one written first", DATES);
      throw new IdmError(400, `The request cannot be processed because it contained an illegal filter assertion value '${illegal.value}' for field '${illegal.field}'`,
        undefined, undefined, true);
    }
    let rows = [...this.records.entries()].filter(([key, row]) => key.startsWith(`managed/${type.name}/`) && matchesFilter(linked.size > 0 ? this.settleLinks(filter, key, linked) : filter, listedIds(this.queried(key, row), reached), policy)).map(([, row]) => structuredClone(row));
    if (query._sortKeys !== undefined) {
      this.evidence.measured("nested query sort keys", "docs/api/10-managed-objects.md");
      this.evidence.assumed("sort nulls first and break ties by insertion order");
      const keys = fields(query._sortKeys);
      rows.sort((a, b) => {
        for (const sort of keys) {
          const descending = sort.startsWith("-");
          const path = sort.replace(/^[+-]/, "");
          const av = fieldValue(a, path) ?? null;
          const bv = fieldValue(b, path) ?? null;
          const cmp = av === bv ? 0 : av === null ? -1 : bv === null ? 1 : av < bv ? -1 : 1;
          if (cmp !== 0) return descending ? -cmp : cmp;
        }
        return 0;
      });
    }
    const { page, cookie } = this.page(rows, type.name, query);
    rows = page;
    const selectors = fields(query._fields);
    if (String(query.executeOnRetrieve) === "true") {
      const transformed: Document[] = [];
      for (const row of rows) transformed.push(await this.read(type, String(row._id), op, false, selectors));
      rows = transformed;
    } else {
      this.evidence.measured("ordinary managed query runs no hooks");
      rows = rows.map((row) => {
        return this.projectVisible(type, this.attach(this.key(type, String(row._id)), row, this.selected(type, selectors)), selectors, op);
      });
    }
    const result: Document = { result: rows, resultCount: rows.length, pagedResultsCookie: cookie,
      totalPagedResults: -1, totalPagedResultsPolicy: "NONE" };
    this.evidence.measured("query counts and internal omission of remainingPagedResults", "docs/api/10-managed-objects.md");
    if (!op.internal) result.remainingPagedResults = -1;
    return result;
  }
}

/** JSON as AIC writes it into a message: `{ "x": 1 }`. */
function spaced(value: JsonValue): string {
  if (Array.isArray(value)) return value.length === 0 ? "[ ]" : `[ ${value.map(spaced).join(", ")} ]`;
  if (!isDocument(value)) return JSON.stringify(value);
  const entries = Object.entries(value).map(([name, one]) => `${JSON.stringify(name)}: ${spaced(one as JsonValue)}`);
  return entries.length === 0 ? "{ }" : `{ ${entries.join(", ")} }`;
}

/** Whether a leaf that matches nothing can only take rows away from the filter's answer. */
function positive(filter: Filter): boolean {
  switch (filter.kind) {
    case "and": case "or": return positive(filter.left) && positive(filter.right);
    case "not": return false;
    default: return true;
  }
}

/** Whether every leaf on `field` is `<property>/_refResourceId eq "..."`. */
function comparesEqual(filter: Filter, field: string): boolean {
  switch (filter.kind) {
    case "and": case "or": return comparesEqual(filter.left, field) && comparesEqual(filter.right, field);
    case "not": return comparesEqual(filter.inner, field);
    case "pr": return filter.field !== field;
    case "cmp": return filter.field !== field || (filter.op === "eq" && pointerParts(field).length === 2 && pointerParts(field)[1] === "_refResourceId");
    default: return true;
  }
}

/** `row` with each named list of links as one object holding the ids, which is how such a filter reads it. */
function listedIds(row: Document, names: readonly string[]): Document {
  if (names.length === 0) return row;
  const view: Document = { ...row };
  for (const name of names) if (Array.isArray(view[name])) {
    view[name] = { _refResourceId: view[name].flatMap((one) => isDocument(one) && typeof one._refResourceId === "string" ? [one._refResourceId] : []) };
  }
  return view;
}

function filterFields(filter: Filter): string[] {
  switch (filter.kind) {
    case "and": case "or": return [...filterFields(filter.left), ...filterFields(filter.right)];
    case "not": return filterFields(filter.inner);
    case "pr": case "cmp": return [filter.field];
    default: return [];
  }
}

export function integer(value: JsonValue | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const number = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 0) throw invalidInput("Invalid non-negative integer query parameter");
  return number;
}

const QUERY_SOURCE = "docs/api/10-managed-objects.md (eq/gt/lt ignore case and edge spaces, 2026-11-04)";
// Probed 2026-11-04 with a case-swapped eq; every one folded (doc 10).
const CASE_PROBED = ["givenName", "sn", "description", "frIndexedString1", "frUnindexedString1"];
const ORDERING = ["gt", "ge", "lt", "le"];
const NEGATED = "docs/api/10-managed-objects.md (Negating a comparison on an absent value, 2026-12-29)";

/**
 * Letter case and edge spaces in string comparisons, from doc 10 (2026-11-04). Only `alpha_user`
 * was probed. Its probes span indexed, unindexed and `description` properties and all folded, which
 * is LDAP caseIgnoreMatch / caseIgnoreOrderingMatch on the DS repository; the unprobed rest of
 * `alpha_user` is assumed to share that rule. `co`/`sw` and every other managed type were not
 * probed, and either guess can be a false pass there (a folding guess passes a "not found" test,
 * an exact guess a `false`-branch test), so a record whose answer turns on them is missing.
 */
function stringPolicy(type: string, evidence: Evidence, jsonStored: (field: string) => JsonStorage): StringPolicy {
  const name = (field: string) => field.replace(/^\//, "");
  return {
    rules(_field, op): Record<RuleDimension, StringRule> {
      if (type !== "alpha_user" || op === "co" || op === "sw") return { case: "unknown", space: "unknown" };
      return { case: "fold", space: "fold" };
    },
    // Round-5 P2-1: measured on alpha_user frIndexedInteger1, an LDAP integer attribute, so the
    // quoted text reaches DS as an integer assertion. Generic types and alpha_user custom_*
    // properties are JSON in DS (caseIgnoreJsonQueryMatch), where coercion is unmeasured.
    quotedInteger(field) {
      const f = name(field);
      if (type !== "alpha_user" || f.startsWith("custom_") || f.includes("/")) return false;
      if (f === "frIndexedInteger1") {
        evidence.measured("eq on alpha_user frIndexedInteger1 matches a quoted integer", "docs/api/10-managed-objects.md (A number matches quoted or unquoted)");
      } else {
        evidence.assumed(`eq on alpha_user ${f} matches a quoted integer like frIndexedInteger1`);
      }
      return true;
    },
    // Round-5 P3-5: nothing measured these beyond the unquoted frIndexedInteger1 eq.
    scalar(field, op, kind) {
      const f = name(field);
      if (kind === "number" && op === "eq" && type === "alpha_user" && f === "frIndexedInteger1") {
        evidence.measured("eq on alpha_user frIndexedInteger1 matches an unquoted integer", "docs/api/10-managed-objects.md (A number matches quoted or unquoted)");
      } else if (kind === "number") {
        evidence.assumed(`${op} on a number property compares JSON numbers numerically`);
      } else {
        evidence.assumed("eq on a boolean property compares JSON booleans");
      }
    },
    // telephoneNumber, the time and integer attributes, the multivalued `pr` rule
    // (crest-filter.cjs `fieldRule`), and a generic type's JSON-stored property: `json` for the
    // measured `managed/*` shape, `jsonOwn` for a type with its own genericMapping entry.
    rule: (field) => {
      const stored = jsonStored(name(field));
      return fieldRule(type, name(field)) ?? (stored === "wildcard" ? "json" : stored === "own" ? "jsonOwn" : null);
    },
    negatedAbsent(field) {
      if (negationNeedsValue(type, field)) {
        evidence.measured("a negated ordering on its own does not match a user record without the property", NEGATED);
        return false;
      }
      const behavior = "an ordering under ! matches a record without the property";
      if (jsonStored(name(field)) === "wildcard") evidence.measured(`${behavior}, on a JSON-stored type`, NEGATED);
      else evidence.assumed(`${behavior}, as on a type under managed/*`);
      return true;
    },
    label(provenance, behavior, source) {
      if (provenance === "measured") evidence.measured(behavior, source);
      else evidence.assumed(behavior);
    },
    used(field, op, dimension) {
      const f = name(field);
      if (dimension === "case") {
        if (op === "eq" && (f === "mail" || f === "userName")) {
          evidence.measured("eq on alpha_user mail and userName ignores letter case",
            "docs/api/10-managed-objects.md (eq on mail and userName is case-insensitive, 2026-11-04)");
        } else if (op === "eq" && CASE_PROBED.includes(f)) {
          evidence.measured(`eq on alpha_user ${CASE_PROBED.join(", ")} ignores letter case`, QUERY_SOURCE);
        } else if (f === "userName" && op !== "le") {
          evidence.measured("gt, ge and lt on alpha_user userName ignore letter case", QUERY_SOURCE);
        } else {
          evidence.assumed(`${op} on alpha_user ${f} ignores letter case: unprobed, assumed like the probed properties`);
        }
      } else if (op === "eq" && (f === "mail" || f === "userName")) {
        evidence.measured("eq on alpha_user mail and userName ignores leading and trailing spaces", QUERY_SOURCE);
      } else {
        evidence.assumed(`${op} on alpha_user ignores leading and trailing spaces like eq on mail and userName`);
      }
    },
    ordered() {
      // Only same-case letters were ordered on the tenant (userName gt "<p>-alicd"); punctuation
      // against folded letters and non-ASCII collation were not.
      evidence.assumed("string ordering compares UTF-16 code units after the case and space rules");
    },
    unknown(field, op, dimension): never {
      const what = {
        case: `${ORDERING.includes(op as Operator) ? "order" : "match"} turns on letter case`,
        space: "match turns on leading, trailing or repeated spaces or non-U+0020 whitespace",
        unicode: "match turns on Unicode normalisation or characters RFC 4518 maps to nothing",
        type: "match compares different JSON types, or an object or null element, which nothing measured",
        presence: "answer for an empty string, array or object is unmeasured",
        rule: "field's DS matching rule is not caseIgnoreMatch (telephone, time or integer), and the probes measured neither this field nor this operator and literal form",
        path: "pointer reads through an array, measured only as a bare eq reached through and alone",
      }[dimension];
      return missing(evidence, `query ${op} whose ${what}: ${type} ${field}`, "openidm-query-filter");
    },
  };
}
