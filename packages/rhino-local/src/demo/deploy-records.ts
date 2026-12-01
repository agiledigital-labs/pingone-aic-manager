/**
 * The log records a deploy writes: what AIC's AM writes when a journey, node or script is changed
 * through its REST config API. This is the ONE place their shape lives; change it here when a
 * capture says otherwise.
 *
 * MEASURED on the sandbox, 2026-12-01 (docs/api/04-scripts.md, 08-logs.md, 09-journeys.md), for a
 * script, a node and a tree alike. A config write is, per object and per transactionId:
 *  - `am-access`: AM-ACCESS-ATTEMPT then AM-ACCESS-OUTCOME, `request: {operation, protocol:
 *    "CREST"}`, the absolute URL in `http.request.path`, `userId` the full DN
 *    `id=<uuid>,ou=user,ou=am-config` of the principal. `component` is "Script" for a script and
 *    "Config" for BOTH a node and a tree (not "Authentication Tree"/"Authentication Node"). A
 *    successful write's `statusCode` is "". A create's `response.detail.revision` is non-null, an
 *    update's null for a script (a node and a tree carry a revision on both).
 *  - a PUT onto an existing object is logged as a phantom CREATE (FAILED, statusCode "412", a
 *    `detail.reason` that differs per kind, see PHANTOM_REASON) and the UPDATE, one transactionId.
 *  - `am-config`: one AM-CONFIG-CHANGE (`topic: "config"`, no `component`, `objectId` the object's
 *    LDAP-style DN, `operation`, `runAs` the internal `id=dsameuser,...`, `userId` the principal,
 *    the same transactionId; an UPDATE adds `changedFields`) for each successful write.
 *  - deleting a tree also deletes its nodes: a second DELETE ATTEMPT (userId dsameuser) and a second
 *    OUTCOME (dsameuser, the cascaded node's revision), both with the tree's path. That cascade's
 *    own am-config record (one per node) is not modelled; a later DELETE of a node is a 404.
 * A bundle import (`aic journey push`) is just these writes, nodes first and the tree last, one
 * transactionId each.
 *
 * NOT measured: the revision value of a create, the elapsed times, `changedFields` contents (they
 * depend on what the write changed), and the principal and client. An ESV change is not modelled.
 * A promotion between tenants is `promotion-records.ts`: it writes no per-object record, only
 * promotion-API calls on `environment-access` and rolling AM/IDM restarts (docs/api/08-logs.md,
 * "Promotions"). These records are the `rest` deploy mode.
 */
import type { LogRecord } from "../logs/record.ts";
import { envelope, httpRequest, isoMillis, type Payload } from "./records.ts";
import { Rng } from "./rng.ts";

export type ChangeKind = "script" | "node" | "tree";
export type ChangeOp = "CREATE" | "UPDATE" | "DELETE";

/** One config object a deploy changed. `nodeType` is set for a node. */
export type Change = { readonly kind: ChangeKind; readonly id: string; readonly nodeType?: string; readonly op: ChangeOp };

/** `payload.component`, measured: a node and a tree are both "Config". Select a deploy by path, not by this. */
export const COMPONENT: Record<ChangeKind, string> = { script: "Script", tree: "Config", node: "Config" };

/** `response.detail.reason` of the refused create that precedes an UPDATE, measured per kind. */
function phantomReason(c: Change, realm: string): string {
  switch (c.kind) {
    case "script":
      return `Script with UUID ${c.id} already exist in realm /${realm}`;
    case "tree":
      return "Precondition Failed";
    default:
      return "Unable to save config: Service already exists";
  }
}

/** The `objectId` of the object's `am-config` record: its place in AM's config tree. */
export function configDn(realm: string, c: Change): string {
  const tail = `ou=services,o=${realm},ou=services,ou=am-config`;
  switch (c.kind) {
    case "script":
      return `ou=${c.id},ou=scriptConfigurations,ou=default,ou=OrganizationConfig,ou=1.0,ou=ScriptingService,${tail}`;
    case "tree":
      return `ou=${c.id},ou=default,ou=OrganizationConfig,ou=1.0,ou=authenticationTreesService,${tail}`;
    default:
      return `ou=${c.id},ou=default,ou=OrganizationConfig,ou=1.0,ou=${c.nodeType ?? ""},${tail}`;
  }
}

/** The internal principal AM's config store runs a write as. */
const CONFIG_RUN_AS = "id=dsameuser,ou=user,ou=am-config";

/** The principal a deploy is attributed to. Invented; the uuid is the docs' placeholder admin. */
export const DEPLOY_PRINCIPAL = "id=a0000001-0000-4000-8000-000000000001,ou=user,ou=am-config";
/** The caller's address (a documentation range) and agent. */
const DEPLOY_CLIENT = { ip: "192.0.2.10", userAgent: "deploy-tool/1.0" };

/** The path of the object in AM's REST config API, as it is recorded (before the origin). */
export function changePath(realm: string, c: Change): string {
  const root = `/am/json/realms/root/realms/${realm}`;
  switch (c.kind) {
    case "script":
      return `${root}/scripts/${c.id}`;
    case "tree":
      return `${root}/realm-config/authentication/authenticationtrees/trees/${c.id}`;
    default:
      return `${root}/realm-config/authentication/authenticationtrees/nodes/${c.nodeType ?? ""}/${c.id}`;
  }
}

const METHOD: Record<ChangeOp, string> = { CREATE: "PUT", UPDATE: "PUT", DELETE: "DELETE" };

/** Gap between one object's write and the next, in virtual nanoseconds. */
const STEP_NS = 80_000_000n;

/**
 * The records for `changes`, the first write at virtual time `ns`. Deterministic in `seed` and
 * `deployNo` (the deploy's ordinal in the run). Every record is stamped after `ns`.
 */
export function deployRecords(
  changes: readonly Change[],
  at: { readonly ns: bigint; readonly seed: string | number; readonly deployNo: number; readonly realm: string; readonly origin: string },
): LogRecord[] {
  const rng = Rng.derive(at.seed, "deploy", at.deployNo);
  const out: LogRecord[] = [];
  for (const [i, c] of changes.entries()) {
    const base = at.ns + 1_000_000n + BigInt(i) * STEP_NS;
    const uuid = rng.uuid();
    let n = 0;
    const write = (ns: bigint, operation: ChangeOp, outcome: undefined | { status: "SUCCESSFUL" | "FAILED"; statusCode: string; elapsedMs: number; detail: Record<string, unknown> }, userId: string = DEPLOY_PRINCIPAL): void => {
      const payload: Payload = {
        _id: `${uuid}-${n++}`,
        client: { ip: DEPLOY_CLIENT.ip },
        component: COMPONENT[c.kind],
        eventName: outcome === undefined ? "AM-ACCESS-ATTEMPT" : "AM-ACCESS-OUTCOME",
        http: {
          request: httpRequest({
            origin: at.origin,
            path: changePath(at.realm, c),
            method: METHOD[operation],
            query: {},
            ip: DEPLOY_CLIENT.ip,
            userAgent: DEPLOY_CLIENT.userAgent,
          }),
        },
        level: "INFO",
        realm: `/${at.realm}`,
        request: { operation, protocol: "CREST" },
        ...(outcome === undefined
          ? {}
          : {
              response: {
                detail: outcome.detail,
                elapsedTime: outcome.elapsedMs,
                elapsedTimeUnits: "MILLISECONDS",
                status: outcome.status,
                statusCode: outcome.statusCode,
              },
            }),
        source: "audit",
        timestamp: isoMillis(ns),
        topic: "access",
        trackingIds: [`${uuid}-${1_000_000 + i}`],
        transactionId: `${uuid}/0/1`,
        userId,
      };
      out.push(envelope("am-access", ns, payload));
    };
    let t = base;
    if (c.op === "UPDATE") {
      // Measured: the create is tried first and refused, 30 ms before the update.
      write(t, "CREATE", undefined);
      write(t + 3_000_000n, "CREATE", {
        status: "FAILED",
        statusCode: "412",
        elapsedMs: 3,
        detail: { reason: phantomReason(c, at.realm) },
      });
      t += 30_000_000n;
    }
    // Deleting a tree deletes its nodes too: a second attempt and a second outcome, run as AM itself.
    const cascade = c.op === "DELETE" && c.kind === "tree";
    write(t, c.op, undefined);
    if (cascade) write(t, c.op, undefined, CONFIG_RUN_AS);
    const ms = 20 + rng.below(40);
    const done = t + BigInt(ms) * 1_000_000n;
    // The config record lands just before the outcome.
    out.push(
      envelope("am-config", done - 2_000_000n, {
        _id: `${uuid}-${n++}`,
        ...(c.op === "UPDATE" ? { changedFields: c.kind === "script" ? ["lastModifiedDate", "script"] : ["uiConfig"] } : {}),
        eventName: "AM-CONFIG-CHANGE",
        level: "INFO",
        objectId: configDn(at.realm, c),
        operation: c.op,
        realm: `/${at.realm}`,
        runAs: CONFIG_RUN_AS,
        source: "audit",
        timestamp: isoMillis(done - 2_000_000n),
        topic: "config",
        trackingIds: [`${uuid}-${1_000_000 + i}`],
        transactionId: `${uuid}/0/1`,
        userId: DEPLOY_PRINCIPAL,
      }),
    );
    const revision = c.kind === "script" ? (c.op === "CREATE" ? rng.hex(16) : null) : rng.hex(16);
    const ok = { status: "SUCCESSFUL", statusCode: "", elapsedMs: ms, detail: { revision } } as const;
    if (cascade) write(done, c.op, ok, CONFIG_RUN_AS);
    write(done, c.op, ok, cascade ? CONFIG_RUN_AS : undefined);
  }
  return out;
}
