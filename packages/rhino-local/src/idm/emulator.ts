import { EmulationFailure, EmulationFailureJournal, emulationFailure } from "../emulation.ts";
/** REST seam and script-facing host adapter. State belongs to an instance; config is shared. */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { EmulationFailureInfo, HostCall, JsonValue } from "../protocol.ts";
import { HostCallError } from "../host-error.ts";
import type { RhinoRunner } from "../runner.ts";
import { Access, checkPatchBody, security, Tokens, ACCESS, type EndUser } from "./access.ts";
import { IdmConfig } from "./config.ts";
import { validateDeclarations } from "./declarations.ts";
import { document, isDocument, own } from "./document.ts";
import { endpoint } from "./endpoints.ts";
import { escapeError, IdmError, invalidInput, missing } from "./errors.ts";
import { header, type IdentityDates, ManagedStore, type Operation, type Reply } from "./managed.ts";
import { Evidence } from "./provenance.ts";
import { RuntimeScripts, type RuntimeScriptProvider } from "./runtime-scripts.ts";
import { Scripts } from "./scripts.ts";
import { DeclaredSyncs, type DeclaredSync, type SyncRun } from "./sync.ts";
import type { ValueVerdict } from "./policy.ts";
import type { Document, ManagedType, PolicyEvaluator, RestRequest, RestResult } from "./types.ts";

const QUERY_FIELDS_SOURCE = "docs/api/24-idm-script-runtime.md (openidm.query fields argument, 2026-12-27)";

export class IdmEmulator {
  readonly config: IdmConfig;
  private readonly runner: RhinoRunner;
  private readonly properties: Record<string, JsonValue>;
  private readonly policy: PolicyEvaluator | undefined;
  private readonly records: Map<string, Document>;
  private readonly evidence = new Evidence();
  private failures = new EmulationFailureJournal();
  private readonly chain = new AsyncLocalStorage<Document>();
  /** The id source of the caller in scope (`withIds`), for a create that names no `_id`. */
  private readonly ids = new AsyncLocalStorage<() => string>();
  private readonly newId: () => string;
  private readonly scripts: Scripts;
  private readonly managed: ManagedStore;
  private readonly sync: DeclaredSyncs;
  private readonly tokens = new Tokens();
  private readonly access: Access;

  /** Built once (a directory provider is indexed at construction) and shared with forks. */
  private readonly runtimeScripts: RuntimeScripts;

  /**
   * `runtimeScripts` supplies IDM's own runtime scripts (a hook's `file`, a
   * `require(id)`): a directory named by IDM's relative paths, or a loader
   * `(scriptPath) => string | undefined`. One it does not supply is the harness
   * fault `idm-runtime-script/<path>`. A directory must be absolute or a `file:`
   * URL, and is validated and indexed here.
   */
  /**
   * `newId` makes the `_id` of a created object that names none (default: a random UUID, which
   * is what AIC gives), and keys the encoded body of an alpha_user password, so a seeded source
   * also seeds those. A caller can override it for the calls it makes with `withIds`.
   *
   * `declaredSync` says what each sync mapping does when a write or a `recon` runs it (`DeclaredSync`).
   */
  constructor(config: IdmConfig, runner: RhinoRunner, options: { policy?: PolicyEvaluator; properties?: Record<string, JsonValue>; runtimeScripts?: RuntimeScriptProvider | RuntimeScripts; newId?: () => string; declaredSync?: Readonly<Record<string, DeclaredSync>> } = {}) {
    this.config = config;
    this.newId = options.newId ?? randomUUID;
    this.runner = runner;
    this.policy = options.policy;
    this.properties = structuredClone(options.properties ?? {});
    this.runtimeScripts = options.runtimeScripts instanceof RuntimeScripts ? options.runtimeScripts : new RuntimeScripts(options.runtimeScripts);
    this.records = new Map();
    this.scripts = new Scripts(runner, this.evidence, (call, context) => this.chain.run(context, () => this.host(call)), this.properties,
      this.runtimeScripts, (fn) => {
        const ids = this.ids.getStore();
        const carried = this.sync.carry(fn);
        return ids === undefined ? carried : (...args) => this.ids.run(ids, () => carried(...args));
      });
    this.sync = new DeclaredSyncs(config, this.evidence, (path) => this.records.get(path), this, options.declaredSync);
    this.managed = new ManagedStore(this.records, this.scripts, this.evidence, this.policy, (type, field) => config.jsonStored(type, field),
      this.sync, (type) => config.storage(type), (type, field) => config.linkStorage(type, field), (name) => config.managedType(name), config.internalRoles, () => (this.ids.getStore() ?? this.newId)());
    this.access = new Access(config, this.evidence, async (path, names) => {
      const context = this.chain.getStore() ?? {};
      return document((await this.route({ request: { method: "GET", path, query: { _fields: [...names] } }, context, internal: true }, "read")).body);
    });
  }

  /** Shares frozen config and runner; copies all records, including nested JSON values. */
  fork(): IdmEmulator {
    const fork = new IdmEmulator(this.config, this.runner, { ...(this.policy ? { policy: this.policy } : {}), properties: this.properties,
      runtimeScripts: this.runtimeScripts, newId: this.newId });
    for (const [key, value] of this.records) fork.records.set(key, structuredClone(value));
    fork.managed.inheritCookies(this.managed);
    fork.managed.inheritMaterialized(this.managed);
    fork.managed.inheritLinks(this.managed);
    fork.managed.inheritPasswordTokens(this.managed);
    fork.sync.inherit(this.sync);
    fork.tokens.inherit(this.tokens);
    fork.failures = this.failures;
    return fork;
  }

  /**
   * An access token of an end user, for the `Authorization: Bearer` header of `request`. What it may do is up to
   * `config/access`. `token` registers one that something else issued, as the journey emulator does for its own.
   */
  endUserToken(holder: EndUser, token: string = randomUUID()): string {
    this.tokens.add(token, holder);
    return token;
  }

  /** Registers a token that is no access token (an id token), or an access token that is no longer one. */
  refuseToken(token: string, why: "idToken" | "revoked"): void { this.tokens.add(token, why); }

  /** Declares, or replaces, what a sync mapping does from here on. */
  declareSync(mapping: string, outcome: DeclaredSync): void { this.sync.declare(mapping, outcome); }

  /** Every run of a sync mapping so far, oldest first, with the source record it ran for. */
  get syncRuns(): readonly SyncRun[] { return this.sync.runs; }

  /** Runs what writes left in the queue of a mapping with `queuedSync`, which AIC does a moment after the write. */
  async drainSyncQueue(): Promise<void> { await this.evidence.run(() => this.sync.drain()); }

  /**
   * Whether `candidate` is the plain text behind an encoded password this emulator issued (a journey's
   * Data Store Decision). Fidelity, not security: the emulator keeps the plain text of every password it encodes.
   */
  verifyPassword(token: string, candidate: string): boolean { return this.managed.verifyPassword(token, candidate); }

  /** What the property's policies say of a value for a new record of `type`: AM asks before it creates one. */
  judgeNewValue(type: ManagedType, name: string, value: string | null): ValueVerdict { return this.managed.judgeNewValue(type, name, value); }

  /**
   * The `_id` of each stored record of `resource` that `name` names, by `userName` in any letter case or by `_id`.
   * It reads the store only: AM looks a user up without IDM, so no hook runs and nothing is recorded.
   */
  identities(resource: string, name: string): string[] {
    const folded = name.toLowerCase();
    return [...this.records].filter(([key, record]) => key.startsWith(`${resource}/`) && !key.slice(resource.length + 1).includes("/") &&
      [record.userName, record._id].some((one) => typeof one === "string" && one.toLowerCase() === folded))
      .map(([key]) => key.slice(resource.length + 1));
  }

  /**
   * A user's record as AM's identity repository has it, or null for none. AM shares the directory with IDM,
   * so no hook runs. The encoded password is left out.
   */
  readIdentity(resource: string, id: string): Document | null { return this.managed.readIdentity(`${resource}/${id}`); }

  /** The dates of a record that still hold what a script stored, with the text it stored. */
  identityDates(resource: string, id: string): IdentityDates { return this.managed.identityDates(`${resource}/${id}`); }

  /** What an AM identity's `store()` leaves in the record: each property's new value, null for a removed one. */
  async storeIdentity(resource: string, id: string, changes: Document, dates: IdentityDates = {}): Promise<void> {
    await this.evidence.run(async () => {
      const type = this.config.managedType(resource.replace(/^managed\//, ""));
      if (!type) missing(this.evidence, `managed type: ${resource}`);
      this.managed.storeIdentity(type, id, changes, dates);
    });
  }

  /**
   * Runs `fn` with `ids` as the source of created objects' ids, for every IDM call made inside it,
   * nested script calls included; `undefined` leaves the emulator's own source.
   */
  withIds<T>(ids: (() => string) | undefined, fn: () => T): T {
    return ids === undefined ? fn() : this.ids.run(ids, fn);
  }

  /** Forks share the audit view; verdict ownership belongs to each operation. */
  get emulationFailures() { return this.failures.entries; }

  private failure(fatal: EmulationFailureInfo): Omit<RestResult, "provenance"> {
    for (const name of fatal.missing ?? []) this.evidence.add("missing", name);
    const status = fatal.kind === "missing" ? 501 : 500;
    return { status, body: new IdmError(status, fatal.message).body, emulation: fatal };
  }

  request(request: RestRequest): Promise<RestResult> {
    return this.failures.run(`request ${request.method} ${request.path}`, () => this.requestOwned(request));
  }

  private async requestOwned(request: RestRequest): Promise<RestResult> {
    const { value, provenance } = await this.evidence.run<Omit<RestResult, "provenance">>(async () => {
      try {
        validateDeclarations(this.config, this.evidence);
        const headers: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [name, value] of Object.entries(request.headers ?? {})) {
          const existing = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
          headers[existing ?? name] = existing ? `${headers[existing]},${value}` : value;
        }
        const context: Document = { http: { method: request.method, path: request.path,
          headers, parameters: { ...request.query } } };
        this.evidence.measured("HTTP header lookup is case insensitive with original key spelling", "docs/api/11-idm-endpoints.md");
        return await this.serve(this.patching({ ...request, headers }), context);
      } catch (error) {
        const fatal = emulationFailure(error);
        if (fatal) return this.failure(fatal);
        if (!(error instanceof IdmError)) return this.failure({ kind: "internal", message: String(error) });
        if (error.assumption) this.evidence.assumed(error.assumption);
        if (error.escapeHttp) this.evidence.measured("endpoint HTTP error strings are HTML escaped recursively", "docs/api/11-idm-endpoints.md");
        // HTTP has no such status: AIC fails to write the error (measured for an endpoint's own).
        if (error.status <= 0) return { status: 500, body: null, rawBody: "" };
        return { status: error.status, body: error.rawBody === undefined ? error.escapeHttp ? escapeError(error.body) : error.body : null,
          ...(error.rawBody === undefined ? {} : { rawBody: error.rawBody }) };
      }
    });
    // A script may catch a host exception, but cannot turn missing emulation into success.
    const absent = provenance.find((entry) => entry.kind === "missing");
    if (absent && !value.emulation) {
      const missing = provenance.filter((entry) => entry.kind === "missing").map((entry) => entry.behavior);
      const fatal: EmulationFailureInfo = { kind: "missing", message: `Missing IDM behavior: ${missing.join(", ")}`, missing };
      const failure = new IdmError(501, fatal.message);
      this.failures.record(fatal, `${request.method} ${request.path}`);
      return { status: failure.status, body: failure.body, emulation: fatal, provenance };
    }
    if (value.emulation) this.failures.record(value.emulation, `${request.method} ${request.path}`);
    return { ...value, provenance };
  }

  /** Attach directly to runner.eval(..., { onCall: emulator.onCall }).
   * REST calls collect nested provenance on their result. Independent script
   * hosts can use hostRequest to inspect REST provenance directly. Host evidence
   * also travels on replies into the evaluation report. Missing evidence travels
   * in the host error metadata and is retained by the outer JVM job even if caught. */
  readonly onCall = async (call: HostCall, journey = false): Promise<JsonValue> => {
    const result = await this.hostRequest(call, journey);
    if (result.emulation) throw new EmulationFailure(result.emulation);
    const absent = result.provenance.filter((entry) => entry.kind === "missing").map((entry) => entry.behavior);
    // A script can throw a code below 400, and its caller still catches it.
    if (result.status >= 400 || result.javaClass !== undefined || absent.length > 0) {
      const body = document(result.body);
      const error = new IdmError(absent.length > 0 ? 501 : result.status, String(body.message), body.detail, undefined, false, undefined, absent.length > 0 ? undefined : result.javaClass);
      if (absent.length === 0) error.javaCause = result.javaCause;
      error.noDetail = result.noDetail === true;
      const host = error.host();
      throw new HostCallError({ class: host.class, code: host.code, message: host.message, detail: host.detail, ...(host.noDetail && { noDetail: true as const }),
        ...(host.reason === undefined ? {} : { reason: host.reason }), ...(host.javaCause === undefined ? {} : { cause: host.javaCause }),
        ...(absent.length > 0 ? { missing: absent } : {}) });
    }
    return result.body;
  };

  /** `journey`: the call is an AM journey script's or node's, whose view of alpha_user omits `password`. */
  hostRequest(call: HostCall, journey = false): Promise<RestResult> {
    return this.failures.run(`host ${call.method} ${String(call.args[0])}`, () => this.hostRequestOwned(call, journey));
  }

  private async hostRequestOwned(call: HostCall, journey: boolean): Promise<RestResult> {
    const { value, provenance } = await this.evidence.run<Omit<RestResult, "provenance">>(async () => {
      try { return { status: 200, body: await this.host(call, journey) }; }
      catch (error) {
        const fatal = emulationFailure(error);
        if (fatal) return this.failure(fatal);
        if (error instanceof IdmError) return { status: error.status, body: error.body, javaClass: error.host().class, ...(error.noDetail && { noDetail: true as const }),
          ...(error.javaCause !== undefined && { javaCause: error.javaCause }) };
        // host() projects errors for the JVM. Recover that shape for this REST result.
        if (isDocument(error) && typeof error.code === "number" && typeof error.message === "string") {
          return { status: error.code, body: new IdmError(error.code, error.message, error.detail).body,
            ...(typeof error.class === "string" && { javaClass: error.class }),
            ...(error instanceof HostCallError && error.noDetail && { noDetail: true as const }),
            ...(error instanceof HostCallError && error.javaCause !== undefined && { javaCause: error.javaCause }) };
        }
        return this.failure({ kind: "internal", message: String(error) });
      }
    });
    if ("emulation" in value && value.emulation) this.failures.record(value.emulation, `host ${call.method} ${String(call.args[0])}`);
    return { ...value, provenance };
  }

  /** The request as CREST reads it: a POST can be a PATCH in two ways. */
  private patching(request: RestRequest): RestRequest {
    const override = request.method === "POST" ? header(request, "X-HTTP-Method-Override") : undefined;
    if (override !== undefined && override.toUpperCase() !== "PATCH") missing(this.evidence, `X-HTTP-Method-Override: ${override}`);
    if (override !== undefined) this.evidence.measured("a POST with X-HTTP-Method-Override: PATCH is a PATCH", ACCESS);
    return override === undefined ? request : { ...request, method: "PATCH" };
  }

  private async serve(request: RestRequest, context: Document): Promise<Reply> {
    const holder = this.tokens.holder(request, this.evidence);
    if (!holder) {
      this.evidence.assumed("context contains originating HTTP fields; authentication is not modeled");
      return this.chain.run(context, () => this.route({ request: this.actionPatch(request, "administrator"), context, internal: false }));
    }
    if (request.method === "PATCH") checkPatchBody(request.body, this.evidence);
    if (!this.records.has(`${holder.component}/${holder.user}`)) {
      this.evidence.measured("the token of a user who is gone is a 500 Access Denied", ACCESS);
      throw new IdmError(500, "Access Denied");
    }
    const caller: Document = { ...context, security: security(holder, this.evidence) };
    return this.chain.run(caller, async () => {
      await this.access.check(request, holder);
      return this.route({ request: this.actionPatch(request, "user"), context: caller, internal: false });
    });
  }

  /** `?_action=patch` on a managed record is a PATCH. Anywhere else it is an action like any other. */
  private actionPatch(request: RestRequest, by: "user" | "administrator"): RestRequest {
    const [root, , id, ...rest] = request.path.replace(/^\/?(?:openidm\/)?/, "").replace(/\/$/, "").split("/");
    if (request.method !== "POST" || request.query?._action !== "patch" || root !== "managed" || !id || rest.length > 0) return request;
    checkPatchBody(request.body, this.evidence, by);
    this.evidence.measured("?_action=patch on a managed record does what a PATCH does", ACCESS);
    const { _action, ...query } = request.query;
    return { ...request, method: "PATCH", query };
  }

  private namedResource(resource: string): string {
    const path = resource.replace(/^\/?(?:openidm\/)?/, "").replace(/\/$/, "");
    // Completeness covers named resources, never the unmeasured namespace roots.
    if (path === "recon") return path;
    if (!path.split("/")[1] || path === "config/endpoint") missing(this.evidence, `resource route: ${path}`);
    return path;
  }

  private async route(op: Operation, forcedMethod?: string): Promise<Reply> {
    validateDeclarations(this.config, this.evidence);
    const path = this.namedResource(op.request.path);
    const parts = path.split("/");
    const recognized = new Set(["_action", "_fields", "_queryFilter", "_queryId", "_queryExpression",
      "_pageSize", "_pagedResultsOffset", "_pagedResultsCookie", "_sortKeys"]);
    if (parts[0] === "managed" && parts.length > 3) recognized.add("_totalPagedResultsPolicy");
    for (const key of Object.keys(op.request.query ?? {})) {
      if (key.startsWith("_") && !recognized.has(key)) missing(this.evidence, `request parameter: ${key}`);
    }
    if (parts[0] === "config") {
      if (op.request.method === "GET" && parts[1] === "endpoint" && parts.length === 3 && this.config.endpointsSupplied && !own(this.config.endpoints, parts[2] ?? "")) {
        return this.knownAbsent("config/endpoint", path, path, op, forcedMethod);
      }
      if (op.request.method !== "GET") missing(this.evidence, `config writes (config is read-only): ${path}`);
      if (Object.keys(op.request.query ?? {}).length > 0) missing(this.evidence, "config read query parameters");
      this.evidence.assumed("config snapshot reads are immediately consistent");
      if (path === "config/managed") return { status: 200, body: structuredClone(this.config.managed) as unknown as JsonValue };
      if (parts[1] === "endpoint" && parts.length === 3) {
        const config = own(this.config.endpoints, parts[2] ?? "");
        if (config) return { status: 200, body: structuredClone(config) as unknown as JsonValue };
      }
      missing(this.evidence, `resource route: ${path}`);
    }
    if (parts[0] === "managed") {
      const type = this.config.managedType(parts[1] ?? "");
      if (!type) return this.knownAbsent("managed", path, path, op, forcedMethod);
      if (parts.length > 5) missing(this.evidence, "managed subresource routing");
      if (parts.length > 3) return this.managed.relationshipRoute(type, parts[2]!, parts[3]!, parts[4], op);
      return this.managed.dispatch(type, parts[2], op);
    }
    if (parts[0] === "endpoint") {
      const config = own(this.config.endpoints, parts[1] ?? "");
      if (!config) {
        return this.knownAbsent("endpoint", path, parts.slice(0, 2).join("/"), op, forcedMethod);
      }
      return endpoint(config, parts.slice(2).join("/"), op, this.scripts, this.evidence, forcedMethod);
    }
    if (path === "recon" && op.request.method === "POST") {
      if (!op.internal) this.evidence.assumed("recon answers a REST caller as it does a script");
      return { status: 200, body: await this.sync.recon({ ...op.request.query }) };
    }
    missing(this.evidence, `resource route: ${path}`);
  }

  private knownAbsent(namespace: "managed" | "endpoint" | "config/endpoint", path: string, resource: string, op: Operation, hostMethod?: string): never {
    const completeness = ({ managed: "managed", endpoint: "endpoints", "config/endpoint": "endpoints" } as const)[namespace];
    if (op.request.method !== "GET" || !this.config.complete[completeness]) missing(this.evidence, `resource route: ${path}`);
    this.evidence.assumed(`caller declared ${completeness} namespace complete`);
    if (namespace === "config/endpoint") this.evidence.assumed("endpoint completeness also establishes config/endpoint snapshot absence");
    if (hostMethod === "read") this.evidence.measured("unconfigured managed/endpoint names read as null internally", "orchestrator p24, 2026-11-02");
    if (hostMethod === "query") {
      if (namespace === "managed") this.evidence.measured("unconfigured managed query throws NotFoundException", "orchestrator p24, 2026-11-02");
      else this.evidence.assumed("unconfigured endpoint query uses the managed NotFoundException diagnostic");
    }
    if (!op.internal && namespace === "managed") this.evidence.measured("a GET of an undeclared managed type is a 404 that names the whole path", "docs/api/10-managed-objects.md");
    else if (!op.internal) this.evidence.assumed("authoritative namespace absence uses REST 404");
    throw new IdmError(404, `Resource '${resource}' not found`, undefined, undefined, true).causedBy(null);
  }

  private async host(call: HostCall, journey = false): Promise<JsonValue> {
    // The engine's module load, not a CREST call (sent only by idmRequire jobs).
    if (call.method === "require") return this.scripts.require(call.args);
    try {
      validateDeclarations(this.config, this.evidence);
      const args = call.args;
      const resource = args[0];
      if (typeof resource !== "string") throw invalidInput("Expected resource name");
      // Check before create can append an id and turn a root into a named route.
      this.namedResource(resource);
      let request: RestRequest;
      const queryAt = (index: number): Document => args[index] === null || args[index] === undefined ? {} : document(args[index]);
      const revisionHeaders = (): Record<string, string> => typeof args[1] === "string" ? { "If-Match": args[1] } : { "If-Match": "*" };
      switch (call.method) {
        case "identity":
        case "session": return missing(this.evidence, `AM ${call.method} host call sent to IDM adapter`);
        case "http": return missing(this.evidence, "HTTP host call sent to IDM adapter");
        case "read": {
          const query = queryAt(1);
          if (args[2] !== undefined) query._fields = args[2];
          request = { method: "GET", path: resource, query };
          break;
        }
        case "query": {
          const query = queryAt(1);
          if (args[2] !== undefined && args[2] !== null) {
            // A string or object never gets here: both engines find no such method for it.
            if (!Array.isArray(args[2])) missing(this.evidence, "query separate non-array fields argument");
            if (Object.hasOwn(query, "_fields")) {
              this.evidence.measured("openidm.query with a _fields parameter and a fields array is refused", QUERY_FIELDS_SOURCE);
              throw new IdmError(400, "Unrecognized request parameter '_fields'");
            }
            if (!args[2].every((field) => typeof field === "string")) missing(this.evidence, "a query fields array holding a value that is not a string");
            this.evidence.measured("openidm.query takes its fields as a third argument; an empty array returns every default field", QUERY_FIELDS_SOURCE);
            if (args[2].length > 0) query._fields = args[2];
          }
          request = { method: "GET", path: resource, query };
          break;
        }
        case "create": {
          if (args[4] !== undefined) missing(this.evidence, "fifth create host argument");
          const body = document(args[2]);
          request = typeof args[1] === "string" ?
            { method: "PUT", path: `${resource.replace(/\/$/, "")}/${args[1]}`, headers: { "If-None-Match": "*" }, query: queryAt(3), body } :
            { method: "POST", path: resource, query: { ...queryAt(3), _action: "create" }, body };
          break;
        }
        case "update":
        case "patch":
          request = { method: call.method === "update" ? "PUT" : "PATCH", path: resource,
            query: queryAt(3), headers: revisionHeaders(), body: args[2] ?? null };
          break;
        case "delete":
          request = { method: "DELETE", path: resource, query: queryAt(2), headers: revisionHeaders() };
          break;
        case "action":
          if (args[4] !== undefined) missing(this.evidence, "fifth action host argument");
          request = { method: "POST", path: resource, query: { ...queryAt(3), _action: args[1] ?? null }, body: args[2] ?? null };
          break;
      }
      const context = this.chain.getStore() ?? {};
      if (call.method !== "read" && call.method !== "query") this.evidence.assumed("nested host writes commit independently");
      const result = await this.route({ request, context, internal: true, ...(journey ? { journey } : {}) }, call.method);
      if (result.rawBody !== undefined) missing(this.evidence, "script host consumption of invalid JSON endpoint output");
      return result.body;
    } catch (error) {
      if (!(error instanceof IdmError)) throw error;
      if (error.assumption) this.evidence.assumed(error.assumption);
      if (call.method === "read" && error.status === 404) {
        this.evidence.measured("openidm.read translates authoritative absence to null");
        return null;
      }
      throw error.host();
    }
  }
}
