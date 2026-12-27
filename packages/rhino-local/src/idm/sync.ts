/**
 * Implicit sync and `recon`, with the outcome of each mapping declared by the test.
 *
 * The emulator does not run a mapping: its transforms, policies and connector belong to the target system. What it models
 * is what the source side sees (docs/api/16-sync-mappings.md, "What a write on a mapping's source sees", 2026-12-27):
 * the mappings run after the write commits, in config order, stopping at the first that fails; a failure never fails the
 * write, and only `onSync` sees it, in `syncResults`. A mapping nobody declared is the fault `idm-implicit-sync/<mapping>`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IdmConfig, SyncMapping } from "./config.ts";
import type { IdmEmulator } from "./emulator.ts";
import { IdmError, missing } from "./errors.ts";
import type { Evidence } from "./provenance.ts";
import type { Document } from "./types.ts";

const SOURCE = "docs/api/16-sync-mappings.md (What a write on a mapping's source sees, 2026-12-27)";

/** One run of a mapping for one source record. */
export type SyncEvent = {
  readonly mapping: string;
  /** What the mapping does to the target: `CREATE` until a run for this record has succeeded, then `UPDATE`. */
  readonly action: "CREATE" | "UPDATE" | "DELETE";
  readonly sourceId: string;
  /** The source record, as it was before the delete when `action` is `DELETE`; null when the source is not a managed record. */
  readonly source: Document | null;
  readonly trigger: "implicit" | "queue" | "recon";
};
/** What a declared mapping did: it worked (`targetId` is what `syncResults` then names), or it failed with this message. */
export type SyncOutcome = "ok" | { readonly targetId: string } | { readonly fail: string };
/**
 * A mapping's outcome, or a function that decides it. The function can write a stand-in target through `idm`, the
 * emulator the mapping runs in, which after a `fork()` is the fork.
 */
export type DeclaredSync = SyncOutcome | ((event: SyncEvent, idm: IdmEmulator) => SyncOutcome | void | Promise<SyncOutcome | void>);
/** One entry of `IdmEmulator.syncRuns`. */
export type SyncRun = SyncEvent & { readonly result: "ok" | "failed"; readonly message?: string };

type Notify = "create" | "update" | "delete";
type Queued = { readonly mapping: SyncMapping; readonly id: string; readonly source: Document | null; readonly deleted: boolean };

const key = (mapping: string, id: string): string => JSON.stringify([mapping, id]);

function checked(name: string, outcome: SyncOutcome | void): Exclude<SyncOutcome, "ok"> | undefined {
  if (outcome === undefined || outcome === "ok") return undefined;
  if (outcome !== null && typeof outcome === "object") {
    if ("fail" in outcome && typeof outcome.fail === "string") return outcome;
    if ("targetId" in outcome && typeof outcome.targetId === "string") return outcome;
  }
  throw new TypeError(`declaredSync.${name}: expected "ok", { targetId } or { fail: "<message>" }, or a function that returns one`);
}

export class DeclaredSyncs {
  private readonly config: IdmConfig;
  private readonly evidence: Evidence;
  private readonly record: (path: string) => Document | undefined;
  private readonly idm: IdmEmulator;
  private declared = new Map<string, DeclaredSync>();
  /** The target id of each (mapping, source record) whose last run left them linked; null when nobody named the target. */
  private links = new Map<string, string | null>();
  private queue: Queued[] = [];
  private draining: Promise<void> | undefined;
  private readonly inDrain = new AsyncLocalStorage<true>();
  private log: SyncRun[] = [];
  private recons = 0;

  constructor(config: IdmConfig, evidence: Evidence, record: (path: string) => Document | undefined, idm: IdmEmulator, declared: Readonly<Record<string, DeclaredSync>> = {}) {
    this.config = config;
    this.evidence = evidence;
    this.record = record;
    this.idm = idm;
    for (const [name, outcome] of Object.entries(declared)) this.declare(name, outcome);
  }

  /** A fork carries on from its parent's links, queue and declarations; what either does next is its own. */
  inherit(parent: DeclaredSyncs): void {
    this.declared = new Map(parent.declared);
    this.links = new Map(parent.links);
    this.queue = structuredClone(parent.queue);
    this.log = structuredClone(parent.log);
  }

  declare(name: string, outcome: DeclaredSync): void {
    if (!this.config.syncMapping(name)) throw new TypeError(`declaredSync.${name}: the supplied config/sync has no mapping of that name`);
    if (typeof outcome !== "function") checked(name, outcome);
    this.declared.set(name, outcome);
  }

  get runs(): readonly SyncRun[] { return structuredClone(this.log); }

  /** Before a write commits: every mapping it will run has a declared outcome. `notified`: the update of a record a changed link notifies. */
  check(type: string, method: Notify, notified = false): void {
    const mappings = this.config.syncMappings(type);
    if (mappings.length === 0) this.evidence.assumed("the supplied config/sync has no mapping with this type as its source, so no implicit sync runs");
    const undeclared = mappings.filter((mapping) => !mapping.disabled && !this.declared.has(mapping.name));
    if (undeclared.length === 0) return;
    const names = undeclared.map((mapping) => mapping.name).join(", ");
    missing(this.evidence, `implicit sync: managed/${type} is the source of sync mapping${undeclared.length > 1 ? "s" : ""} ${names}; ` +
      `on AIC the committed ${method} runs ${undeclared.length > 1 ? "them" : "it"} and the emulator does not know with what outcome, so the ${method} is refused${notified ? "; it is of a record that another write notified, and that write has committed" : " before it commits"}: ` +
      `declare one for each, as new IdmEmulator(config, runner, { declaredSync: { ${JSON.stringify(undeclared[0]!.name)}: "ok" } })`,
    `idm-implicit-sync/${undeclared[0]!.name}`);
  }

  /** After a write commits: runs the mappings and returns the `syncResults` the type's `onSync` sees. */
  async notify(type: string, id: string, record: Document, method: Notify): Promise<Document> {
    const reconId = `${randomUUID()}/0`;
    const details: Document[] = [];
    let success = true;
    for (const mapping of this.config.syncMappings(type)) {
      if (mapping.disabled) {
        this.evidence.measured("enableSync: false skips a mapping on a write", SOURCE);
        continue;
      }
      if (mapping.queued) {
        this.evidence.measured("a queuedSync mapping reports QUEUED to onSync and runs later", SOURCE);
        this.queue.push({ mapping, id, source: structuredClone(record), deleted: method === "delete" });
        details.push({ sourceId: id, result: "QUEUED", mapping: mapping.name, targetObjectSet: mapping.target });
        continue;
      }
      this.evidence.measured("implicit sync runs a type's mappings in config order after the write commits, stops at the first failure and never fails the write", SOURCE);
      const { run, before } = await this.run(mapping, id, record, method === "delete", "implicit");
      if (!run) continue;
      const target = this.links.get(key(mapping.name, id)) ?? before;
      if (run.action !== "CREATE" || run.result === "ok" && typeof target !== "string") this.evidence.assumed("syncDetails of a declared mapping leave out what only the target knows: targetId unless declared, and oldTargetValue");
      details.push({ reconId, mapping: mapping.name,
        situation: { CREATE: "ABSENT", UPDATE: "CONFIRMED", DELETE: "SOURCE_MISSING" }[run.action], action: run.action, sourceId: id,
        linkQualifier: "default", ...(typeof target === "string" ? { targetId: target } : {}), ambiguousTargetIds: null,
        ...(run.action === "CREATE" ? { oldTargetValue: null } : {}),
        ...(run.message === undefined ? {} : { cause: { code: 409, reason: "Conflict", message: run.message } }),
        result: run.result === "ok" ? "SUCCESSFUL" : "FAILED", targetObjectSet: mapping.target });
      if (run.message !== undefined) this.evidence.assumed("a declared failure's cause has the code 409 and the reason Conflict");
      success = run.result === "ok";
      if (!success) break;
    }
    return { success, syncDetails: details, action: { create: "notifyCreate", update: "notifyUpdate", delete: "notifyDelete" }[method] };
  }

  /** Runs what `queuedSync` mappings hold, oldest first, as AIC does a moment after the write. */
  async drain(): Promise<void> {
    // Called from a mapping's own function: the drain that function runs in goes on to the rest.
    if (this.inDrain.getStore()) return;
    while (this.draining) await this.draining;
    this.draining = this.inDrain.run(true, () => this.runQueue()).finally(() => { this.draining = undefined; });
    await this.draining;
  }

  /** `fn` for a script's host call, which comes back without the async context it was made in. */
  carry<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return this.inDrain.getStore() ? (...args) => this.inDrain.run(true, () => fn(...args)) : fn;
  }

  private async runQueue(): Promise<void> {
    for (let entry = this.queue[0]; entry; entry = this.queue[0]) {
      await this.run(entry.mapping, entry.id, entry.source, entry.deleted, "queue");
      this.queue.shift();
    }
  }

  private async run(mapping: SyncMapping, id: string, source: Document | null, deleted: boolean, trigger: SyncEvent["trigger"]): Promise<{ run?: SyncRun; before: string | null | undefined }> {
    const link = key(mapping.name, id);
    const before = this.links.get(link);
    if (deleted && before === undefined) {
      this.evidence.assumed("deleting a source record that no run of the mapping linked to a target does nothing");
      return { before };
    }
    const event: SyncEvent = { mapping: mapping.name, action: deleted ? "DELETE" : before === undefined ? "CREATE" : "UPDATE", sourceId: id, source: structuredClone(source), trigger };
    this.evidence.assumed("a sync mapping has the outcome the test declared for it");
    const declared = this.declared.get(mapping.name)!;
    const outcome = checked(mapping.name, typeof declared === "function" ? await declared(event, this.idm) : declared);
    const failure = outcome && "fail" in outcome ? outcome.fail : undefined;
    if (failure === undefined) {
      if (deleted) this.links.delete(link);
      else this.links.set(link, outcome && "targetId" in outcome ? outcome.targetId : before ?? null);
    }
    const run: SyncRun = { ...event, result: failure === undefined ? "ok" : "failed", ...(failure === undefined ? {} : { message: failure }) };
    this.log.push(run);
    return { run, before };
  }

  /** `openidm.action("recon", "reconById", content, { mapping, id })`. */
  async recon(query: Document): Promise<Document> {
    const { _action: action, mapping: name, id, waitForCompletion: wait, ...other } = query;
    if (action !== "reconById") missing(this.evidence, `recon action: ${String(action)}`);
    if (Object.keys(other).length > 0) missing(this.evidence, `recon parameter: ${Object.keys(other).join(", ")}`);
    this.evidence.measured("recon reconById answers an id and a state, whatever became of the record, and names a missing or unknown parameter", SOURCE);
    if (name === undefined || name === null) throw new IdmError(400, "/mapping: Expecting a value");
    const mapping = this.config.syncMapping(String(name));
    if (!mapping) throw new IdmError(404, `ObjectMapping specified by ${String(name)} not found.`);
    if (id === undefined || id === null) throw new IdmError(400, "Action reconById requires a parameter 'id' with the identifier(s) to reconcile");
    if (typeof id !== "string") missing(this.evidence, "recon reconById with an id that is not a string");
    if (!this.declared.has(mapping.name)) {
      missing(this.evidence, `recon of sync mapping ${mapping.name}, whose outcome the emulator does not know: declare one, as new IdmEmulator(config, runner, { declaredSync: { ${JSON.stringify(mapping.name)}: "ok" } })`,
        `idm-implicit-sync/${mapping.name}`);
    }
    const managed = mapping.source.startsWith("managed/");
    const source = this.record(`${mapping.source}/${id}`) ?? null;
    if (!managed) this.evidence.assumed("a recon of a source outside managed/ finds the record");
    if (wait === undefined) this.evidence.assumed("a recon nobody waits for has run by the time the action returns");
    await this.run(mapping, id, source, managed && source === null, "recon");
    return { _id: `${randomUUID()}-${++this.recons}`, state: String(wait) === "true" ? "SUCCESS" : "ACTIVE" };
  }
}
