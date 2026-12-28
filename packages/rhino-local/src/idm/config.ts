/** Immutable tenant config snapshot, shared by emulator forks. No disk loading. */
import type { JsonValue } from "../protocol.ts";
import { InternalRoles } from "./internal-roles.ts";
import type { ConfigInput, EndpointConfig, ManagedConfig, ManagedType } from "./types.ts";

/**
 * Where DS stores a managed type's records. `generic`: JSON in `ou=managed` (the `managed/*`
 * generic mapping, or a per-type `genericMapping` entry); `explicit`: a type with its own LDAP
 * object class; `unknown`: no `repo` supplied, or a repo naming the type in both sections.
 * `alpha_user` / `bravo_user` are explicit by name (docs/api/14).
 */
export type StorageKind = "generic" | "explicit" | "unknown";
/** How a property is JSON-stored (`IdmConfig.jsonStored`): via `managed/*` alone, via the type's own entry, or not. */
export type JsonStorage = "wildcard" | "own" | false;
/**
 * How `config/repo.ds` stores one end of a link (`IdmConfig.linkStorage`): `reference`, in an attribute of the record;
 * `reverse`, read through the `reference` of the other end; `generic`, in an entry of its own; `unknown`, no `repo` says.
 */
export type LinkStorage = "reference" | "reverse" | "generic" | "unknown";
/**
 * What the emulator uses of a `config/sync` mapping (docs/api/16-sync-mappings.md). `queued`: `queuedSync.enabled` is
 * true, so a write only enqueues it. `disabled`: `enableSync` is false, so a write does not run it at all.
 */
export type SyncMapping = { readonly name: string; readonly source: string; readonly target: string; readonly queued: boolean; readonly disabled: boolean };

const USER_TYPES = ["alpha_user", "bravo_user"];
/** The relationships Ping's own `config/repo.ds` maps, for a configuration supplied without one. */
const STOCK_LINKS: Readonly<Record<string, Readonly<Record<string, LinkStorage>>>> = {
  user: { _meta: "reference", _notifications: "reference", adminOfOrg: "reference", authzRoles: "reference", manager: "reference",
    memberOfOrg: "reference", ownerOfOrg: "reference", reports: "reverse", roles: "reference" },
  role: { members: "reverse" },
};

function section(repo: Readonly<Record<string, JsonValue>> | undefined, name: string): Record<string, JsonValue> | undefined {
  const mapping = repo?.resourceMapping;
  if (mapping === null || typeof mapping !== "object" || Array.isArray(mapping)) return undefined;
  const value = (mapping as Record<string, JsonValue>)[name];
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, JsonValue> : undefined;
}
const has = (object: Record<string, JsonValue> | undefined, key: string): boolean =>
  object !== undefined && Object.prototype.hasOwnProperty.call(object, key);

/** Validate caller data before cloning can erase a non-plain prototype. */
function plainObject(value: unknown, path: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError(`Invalid IDM configuration: ${path} must be a plain object`);
  }
}

function freeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  if (!Array.isArray(value)) Object.setPrototypeOf(value, null);
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

export class IdmConfig {
  readonly managed: ManagedConfig;
  readonly endpoints: Readonly<Record<string, EndpointConfig>>;
  /** Presence of a snapshot alone does not establish namespace completeness. */
  readonly endpointsSupplied: boolean;
  readonly complete: Readonly<{ managed: boolean; endpoints: boolean }>;
  /** The tenant's `config/access`, if supplied. */
  readonly access: ConfigInput["access"] | undefined;
  readonly internalRoles: InternalRoles;
  private readonly types: ReadonlyMap<string, ManagedType>;
  private readonly repo: Readonly<Record<string, JsonValue>> | undefined;
  /** Mappings by source resource (`managed/<type>`), in config order. */
  private readonly syncSources: ReadonlyMap<string, readonly SyncMapping[]>;
  private readonly syncNames: ReadonlyMap<string, SyncMapping>;

  constructor(input: ConfigInput) {
    plainObject(input, "input");
    plainObject(input.managed, "managed");
    if (!Array.isArray(input.managed.objects)) throw new TypeError("Invalid IDM configuration: managed.objects must be an array");
    for (const [index, type] of input.managed.objects.entries()) {
      plainObject(type, `managed.objects[${index}]`);
      if (typeof type.name !== "string" || type.name.length === 0) throw new TypeError(`Invalid IDM configuration: managed.objects[${index}].name must be a nonempty string`);
    }
    if (input.endpoints !== undefined) plainObject(input.endpoints, "endpoints");
    if (input.repo !== undefined) plainObject(input.repo, "repo");
    if (input.sync === undefined) {
      throw new TypeError("Invalid IDM configuration: sync is required: pass the tenant's config/sync as read, or { mappings: [] } to state that it has no mappings");
    }
    {
      plainObject(input.sync, "sync");
      if (!Array.isArray(input.sync.mappings)) throw new TypeError("Invalid IDM configuration: sync.mappings must be an array");
      for (const [index, mapping] of input.sync.mappings.entries()) {
        plainObject(mapping, `sync.mappings[${index}]`);
        const { name, source } = mapping as Record<string, JsonValue>;
        if (typeof name !== "string" || name.length === 0 || typeof source !== "string" || source.length === 0) {
          throw new TypeError(`Invalid IDM configuration: sync.mappings[${index}] needs a nonempty string name and source`);
        }
      }
    }
    if (input.access !== undefined) {
      plainObject(input.access, "access");
      if (!Array.isArray(input.access.configs)) throw new TypeError("Invalid IDM configuration: access.configs must be an array");
      for (const [index, rule] of input.access.configs.entries()) {
        plainObject(rule, `access.configs[${index}]`);
        for (const [key, value] of Object.entries(rule)) {
          if (["pattern", "roles", "methods", "actions", "customAuthz", "excludePatterns"].includes(key) && typeof value !== "string")
            throw new TypeError(`Invalid IDM configuration: access.configs[${index}].${key} must be a string`);
        }
        for (const key of ["pattern", "roles", "methods"] as const) {
          if (typeof rule[key] !== "string") throw new TypeError(`Invalid IDM configuration: access.configs[${index}] needs a string ${key}`);
        }
      }
    }
    if (input.internalRoles !== undefined) {
      if (!Array.isArray(input.internalRoles)) throw new TypeError("Invalid IDM configuration: internalRoles must be an array");
      const ids = new Set<string>();
      for (const [index, role] of input.internalRoles.entries()) {
        plainObject(role, `internalRoles[${index}]`);
        if (typeof role._id !== "string" || role._id.length === 0) throw new TypeError(`Invalid IDM configuration: internalRoles[${index}]._id must be a nonempty string`);
        for (const key of ["_rev", "name", "description", "condition"] as const) {
          if (!["string", "undefined"].includes(typeof role[key]) && role[key] !== null) throw new TypeError(`Invalid IDM configuration: internalRoles[${index}].${key} must be a string`);
        }
        if (ids.has(role._id)) throw new TypeError(`Invalid IDM configuration: two internalRoles have the _id ${role._id}`);
        ids.add(role._id);
      }
    }
    if (input.complete !== undefined) {
      plainObject(input.complete, "complete");
      for (const [namespace, value] of Object.entries(input.complete)) {
        if (!["managed", "endpoints"].includes(namespace) || typeof value !== "boolean") {
          throw new TypeError("Invalid IDM configuration: complete supports only boolean managed/endpoints flags");
        }
      }
      if (input.complete.endpoints === true && input.endpoints === undefined) {
        throw new TypeError("Invalid IDM configuration: complete.endpoints requires an endpoints map");
      }
    }
    const snapshot = structuredClone(input);
    freeze(snapshot);
    this.managed = snapshot.managed;
    this.endpointsSupplied = snapshot.endpoints !== undefined;
    this.endpoints = snapshot.endpoints ?? Object.freeze({});
    this.repo = snapshot.repo;
    this.access = snapshot.access;
    this.internalRoles = new InternalRoles(snapshot.internalRoles);
    const sources = new Map<string, SyncMapping[]>();
    const names = new Map<string, SyncMapping>();
    for (const mapping of snapshot.sync.mappings as Array<Record<string, JsonValue>>) {
      const source = (mapping.source as string).replace(/^\/+|\/+$/g, "");
      const queuedSync = mapping.queuedSync;
      const queued = queuedSync !== null && typeof queuedSync === "object" && !Array.isArray(queuedSync) && queuedSync.enabled === true;
      const read: SyncMapping = { name: mapping.name as string, source, target: typeof mapping.target === "string" ? mapping.target : "", queued, disabled: mapping.enableSync === false };
      if (names.has(read.name)) throw new TypeError(`Invalid IDM configuration: two sync mappings are named ${read.name}`);
      names.set(read.name, read);
      sources.set(source, [...(sources.get(source) ?? []), read]);
    }
    this.syncSources = sources;
    this.syncNames = names;
    this.complete = Object.freeze({ managed: snapshot.complete?.managed === true, endpoints: snapshot.complete?.endpoints === true });
    const types = new Map<string, ManagedType>();
    for (const type of this.managed.objects) {
      if (types.has(type.name)) throw new Error(`Duplicate managed type: ${type.name}`);
      types.set(type.name, type);
    }
    this.types = types;
    Object.freeze(this);
  }

  managedType(name: string): ManagedType | undefined {
    return this.types.get(name);
  }

  /** The sync mappings whose source is `managed/<type>`, in config order; empty when there are none. */
  syncMappings(type: string): readonly SyncMapping[] {
    return this.syncSources.get(`managed/${type}`) ?? [];
  }

  /** The sync mapping of that name. */
  syncMapping(name: string): SyncMapping | undefined { return this.syncNames.get(name); }

  /** The type's storage kind, read from the supplied `config/repo.ds` (see `StorageKind`). */
  storage(type: string): StorageKind {
    if (USER_TYPES.includes(type)) return "explicit";
    if (this.repo === undefined) return "unknown";
    const key = `managed/${type}`;
    const explicit = has(section(this.repo, "explicitMapping"), key);
    const generic = section(this.repo, "genericMapping");
    const own = has(generic, key);
    if (explicit && own) return "unknown";
    if (explicit) return "explicit";
    return own || has(generic, "managed/*") ? "generic" : "unknown";
  }

  /** How a relationship property's links are stored (see `LinkStorage`). */
  linkStorage(type: string, field: string): LinkStorage {
    const entry = section(this.repo, "genericMapping")?.[`managed/${type}`] ?? section(this.repo, "explicitMapping")?.[`managed/${type}`];
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const { properties } = entry;
      const mapped = properties !== null && typeof properties === "object" && !Array.isArray(properties) && has(properties, field) ? properties[field] : undefined;
      const kind = mapped !== null && typeof mapped === "object" && !Array.isArray(mapped) ? mapped.type : undefined;
      return kind === "reference" ? "reference" : kind === "reverseReference" ? "reverse" : "generic";
    }
    const stock = /^(?:alpha|bravo)_(user|role)$/.exec(type)?.[1];
    if (stock !== undefined) return STOCK_LINKS[stock]![field] ?? (this.repo === undefined ? "unknown" : "generic");
    return this.repo === undefined ? "unknown" : "generic";
  }

  /**
   * Whether a top-level property of a type is stored as JSON in DS, and through which mapping: a
   * generic type's property that its `genericMapping` entry does not map to an attribute of its
   * own (a mapped relationship is listed under `properties`). `wildcard` is the measured shape (the
   * type is covered by `managed/*` alone); `own` is a type with an entry of its own, whose JSON
   * keys and matching rule were not measured (review pf-01 P3-1); `false` is not JSON.
   */
  jsonStored(type: string, field: string): JsonStorage {
    if (field.includes("/") || this.storage(type) !== "generic") return false;
    const entry = section(this.repo, "genericMapping")?.[`managed/${type}`];
    if (entry === undefined) return "wildcard";
    const properties = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, JsonValue>).properties : undefined;
    return properties !== null && typeof properties === "object" && !Array.isArray(properties) && has(properties as Record<string, JsonValue>, field) ? false : "own";
  }
}
