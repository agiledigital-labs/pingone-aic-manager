/** REST and config contracts for the IDM core. No test framework or transport types. */
import type { EmulationFailureInfo, HostCause, JsonValue } from "../protocol.ts";

export type Document = { [key: string]: JsonValue };
export type Script = {
  readonly type: string;
  readonly source?: string;
  readonly file?: string;
  readonly globals?: Readonly<Document>;
};
export type PropertyConfig = {
  /** One JSON type, or a list such as `["string", "null"]`. */
  readonly type?: string | readonly string[];
  readonly onValidate?: Script;
  readonly onStore?: Script;
  readonly onRetrieve?: Script;
  readonly [key: string]: unknown;
};
export type Hook = "onCreate" | "onUpdate" | "onValidate" | "onStore" |
  "postCreate" | "postUpdate" | "onRetrieve" | "onRead" | "onDelete" |
  "postDelete" | "onSync";
export type ManagedType = {
  readonly name: string;
  readonly schema: {
    readonly properties: Readonly<Record<string, PropertyConfig>>;
    readonly [key: string]: unknown;
  };
  readonly actions?: Readonly<Record<string, Script>>;
  readonly [key: string]: unknown;
} & Partial<Readonly<Record<Hook, Script>>>;
export type ManagedConfig = {
  readonly objects: readonly ManagedType[];
  readonly [key: string]: unknown;
};
export type EndpointConfig = Script | {
  readonly type: "scripted";
  readonly script: Script;
  readonly [key: string]: unknown;
};
/** One rule of `config/access`. Lists are comma-separated strings, and `*` is a wildcard. */
export type AccessRule = {
  readonly pattern: string;
  readonly roles: string;
  readonly methods: string;
  readonly actions?: string;
  readonly customAuthz?: string;
  readonly excludePatterns?: string;
};
/** A role as `GET /openidm/internal/role?_queryFilter=true` lists it. What else the tenant returns is not read. */
export type InternalRole = {
  readonly _id: string;
  readonly _rev?: string;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly condition?: string | null;
  readonly [key: string]: unknown;
};
export type ConfigInput = {
  readonly managed: ManagedConfig;
  /** Keys are bare endpoint names, as in config/endpoint/<name>. */
  readonly endpoints?: Readonly<Record<string, EndpointConfig>>;
  /** Maps are partial unless the caller explicitly declares the namespace complete. */
  readonly complete?: { readonly managed?: boolean; readonly endpoints?: boolean };
  /**
   * The tenant's `config/repo.ds`, as read. Optional: it is how the emulator learns a managed
   * type's storage kind (`IdmConfig.storage`). Without it a generic type's number queries keep
   * the undecided faults the JSON-storage measurement would otherwise retire. Pass the whole
   * document: a partial one holding only `managed/*` makes every non-user type generic, including
   * types the tenant maps under `explicitMapping`, and nothing here can tell (review pf-01 P3-7).
   */
  readonly repo?: Readonly<Record<string, JsonValue>>;
  /**
   * The tenant's `config/sync`, as read (`{ mappings: [...] }`). **Required** (E15c): it is how the
   * emulator learns which managed types are a mapping's source, and a committed write on such a
   * type runs the mapping on AIC (implicit sync, docs/api/16-sync-mappings.md). The test declares
   * each one's outcome (`declaredSync` of `IdmEmulator`); a write on the source of a mapping with
   * none is the harness fault `idm-implicit-sync/<mapping>`. Pass
   * `{ mappings: [] }` to state that the tenant has no mappings; that is the caller's claim, like
   * `complete.managed`. There is no default, because a missing `sync` would otherwise be an
   * unrecorded assumption on every managed write.
   */
  readonly sync: Readonly<Record<string, JsonValue>>;
  /**
   * The tenant's `config/access`, as read (`{ configs: [...] }`): what an end user's access token may do
   * (`IdmEmulator.endUserToken`). It is needed only for a request that carries one. A request without one is
   * an administrator's, as before.
   */
  readonly access?: { readonly configs: readonly AccessRule[]; readonly [key: string]: unknown };
  /**
   * The tenant's internal roles, as listed (the `result` of `internal/role?_queryFilter=true`), which a relationship
   * such as `authzRoles` links to. The roles every tenant has are known without it. Supplied, it is the whole list: a
   * link to a role that is not in it is AIC's 400. Without it, a link to an unknown role is a fault.
   */
  readonly internalRoles?: readonly InternalRole[];
};
export type RestRequest = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Readonly<Record<string, JsonValue>>;
  headers?: Readonly<Record<string, string>>;
  body?: JsonValue;
};
export type Provenance = {
  kind: "measured" | "assumed" | "missing";
  behavior: string;
  source?: string;
};
export type RestResult = {
  /** The exception class a script sees. `hostRequest` sets it for every failure but one of the emulator's own (`emulation`), so it tells a thrown 200 from a success; `request` does not. */
  javaClass?: string;
  /** The error's empty detail stands for none (see HostError). */
  noDetail?: true;
  /** What a script's `getCause()` gives, where it was measured. */
  javaCause?: HostCause | null;
  emulation?: EmulationFailureInfo;
  status: number;
  body: JsonValue;
  /** Exact UTF-8 response bytes when the tenant produced non-JSON/empty output.
   * In that case body is null; transports must send rawBody verbatim. */
  rawBody?: string;
  provenance: readonly Provenance[];
};
/** Policy is deliberately a separate seam: plug in the tenant's policy.js later.
 * Throw the runner's HostCallError to reject a write with a CREST status/detail. */
export type PolicyEvaluator = (input: {
  object: Document;
  schema: ManagedType["schema"];
  request: RestRequest;
  internal: boolean;
}) => void | Promise<void>;
