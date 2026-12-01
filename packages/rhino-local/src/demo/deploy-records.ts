/**
 * The log records a deploy writes: what AIC's AM writes when a journey, node or script is changed
 * through its REST config API. This is the ONE place their shape lives; change it here when a
 * sandbox capture says otherwise.
 *
 * What is MEASURED (docs/api/04-scripts.md, docs/api/08-logs.md, 2026-08-10): a config write to an
 * AM script is logged in `am-access`, `component: "Script"`, as AM-ACCESS-ATTEMPT then
 * AM-ACCESS-OUTCOME, with `request: {operation, protocol: "CREST"}`, the absolute URL in
 * `http.request.path`, and `userId` the full DN `id=<uuid>,ou=user,ou=am-config` of the principal.
 * A PUT onto an existing script is logged as a phantom CREATE (FAILED, statusCode "412", reason
 * `Script with UUID <id> already exist in realm /<realm>`) and then the UPDATE (SUCCESSFUL), one
 * transactionId; a genuine create has a non-null `response.detail.revision`, an update's is null; a
 * successful write's `statusCode` is "". There is no `am-config` or `idm-config` record for it.
 *
 * What is NOT measured: how a journey (tree) or node write is logged. Assumed to be the same
 * `am-access` pair with the CREST resource path of the config API
 * (`.../realm-config/authentication/authenticationtrees/trees/<name>` and `.../nodes/<type>/<id>`),
 * the `component` names in `COMPONENT` below, one UPDATE with no phantom CREATE, and, for a delete,
 * `request.operation: "DELETE"` with `http.request.method: "DELETE"`. The revision value of a
 * create, the elapsed times, and the principal and client are invented.
 */
import type { LogRecord } from "../logs/record.ts";
import { envelope, httpRequest, isoMillis, type Payload } from "./records.ts";
import { Rng } from "./rng.ts";

export type ChangeKind = "script" | "node" | "tree";
export type ChangeOp = "CREATE" | "UPDATE" | "DELETE";

/** One config object a deploy changed. `nodeType` is set for a node. */
export type Change = { readonly kind: ChangeKind; readonly id: string; readonly nodeType?: string; readonly op: ChangeOp };

/** `payload.component`. "Script" is measured; the other two are guesses. Select deploys by path, not by these. */
export const COMPONENT: Record<ChangeKind, string> = { script: "Script", tree: "Authentication Tree", node: "Authentication Node" };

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
    const write = (ns: bigint, operation: ChangeOp, outcome: undefined | { status: "SUCCESSFUL" | "FAILED"; statusCode: string; elapsedMs: number; detail: Record<string, unknown> }): void => {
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
        userId: DEPLOY_PRINCIPAL,
      };
      out.push(envelope("am-access", ns, payload));
    };
    let t = base;
    if (c.op === "UPDATE" && c.kind === "script") {
      // Measured: the create is tried first and refused, 30 ms before the update.
      write(t, "CREATE", undefined);
      write(t + 3_000_000n, "CREATE", {
        status: "FAILED",
        statusCode: "412",
        elapsedMs: 3,
        detail: { reason: `Script with UUID ${c.id} already exist in realm /${at.realm}` },
      });
      t += 30_000_000n;
    }
    write(t, c.op, undefined);
    const ms = 20 + rng.below(40);
    write(t + BigInt(ms) * 1_000_000n, c.op, {
      status: "SUCCESSFUL",
      statusCode: "",
      elapsedMs: ms,
      detail: { revision: c.op === "CREATE" ? rng.hex(16) : null },
    });
  }
  return out;
}
