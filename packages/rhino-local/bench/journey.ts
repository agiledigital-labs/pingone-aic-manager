/**
 * What one step of the journey and IDM emulator costs, by kind of step.
 *
 *     node bench/journey.ts [records]
 *
 * `records` is how many users the store already holds (default 200). A step that
 * slows down as it grows does work for every record.
 */
import { SUCCESS_NODE_ID as SUCCESS } from "../src/aic/constants.ts";
import { IdmConfig, IdmEmulator } from "../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator } from "../src/journey/index.ts";
import { RhinoRunner } from "../src/runner.ts";

const RECORDS = Number(process.argv[2] ?? 200), WARMUP = 60, ROUNDS = 100;
const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const text = { type: "string" };
const link = (path: string, reverse: string) => ({ type: "relationship", resourceCollection: [{ path, query: { queryFilter: "true", fields: ["name"] } }],
  reverseRelationship: true, reversePropertyName: reverse, properties: { _ref: text, _refProperties: { type: "object", properties: {} } } });
const managed = { objects: [
  { name: "alpha_user", schema: { required: ["userName"], properties: { userName: { ...text, searchable: true }, givenName: text, mail: text,
    manager: link("managed/alpha_user", "reports"), reports: { type: "array", items: link("managed/alpha_user", "manager") } } } },
  { name: "alpha_team", schema: { properties: { name: text } }, onCreate: { type: "text/javascript", source: "object.name = object.name.trim();" } },
] };
const script = (source: string) => ({ evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") });
const node = (connections: Record<string, string>) => ({ nodeType: "ScriptedDecisionNode", connections });

const runner = await RhinoRunner.spawn();
const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: managed as never }), runner);
const journey = new JourneyEmulator(new JourneyConfig({
  realm: "alpha",
  trees: { one: { entryNodeId: "a", nodes: { a: node({ true: SUCCESS }) } }, idm: { entryNodeId: "q", nodes: { q: node({ true: SUCCESS }) } },
    ten: { entryNodeId: "n0", nodes: Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`n${n}`, node({ true: n === 9 ? SUCCESS : `n${n + 1}` })])) } },
  nodes: { ScriptedDecisionNode: Object.fromEntries([["a", "go"], ["q", "query"], ...Array.from({ length: 10 }, (_, n) => [`n${n}`, "go"])].map(([id, name]) => [id, { script: name, outcomes: ["true"] }])) } as never,
  scripts: { go: script(`nodeState.putShared("username", "user1"); action.goTo("true");`),
    query: script(`nodeState.putShared("username", "user1"); openidm.query("managed/alpha_user", { _queryFilter: 'userName eq "user1"' }); action.goTo("true");`) },
}), runner, idm, {});

const ok = async (reply: Promise<{ status: number; body?: unknown }>): Promise<void> => {
  const { status, body } = await reply;
  if (status >= 300) throw new Error(`${status} ${JSON.stringify(body)}`);
};
const put = (n: number, to = idm) => to.request({ method: "PUT", path: `managed/alpha_user/${ID(n)}`, headers: { "If-None-Match": "*" },
  body: { userName: `user${n}`, givenName: "Zed", ...(n > 1 ? { manager: { _ref: `managed/alpha_user/${ID(1 + (0))}` } } : {}) } });
const login = (tree: string, engine = journey) => engine.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: tree }, body: {} });

const start = performance.now();
for (let n = 1; n <= RECORDS; n += 1) await ok(put(n));
console.log(`${"load, each record".padEnd(34)} mean   ${((performance.now() - start) / RECORDS).toFixed(2)} ms`);
let next = RECORDS;
const steps: Record<string, () => unknown> = {
  "read a user": () => ok(idm.request({ method: "GET", path: `managed/alpha_user/${ID(1)}`, query: { _fields: "userName" } })),
  "patch a user": () => ok(idm.request({ method: "PATCH", path: `managed/alpha_user/${ID(2)}`, body: [{ operation: "replace", field: "givenName", value: "Y" }] })),
  "query one user by userName": () => ok(idm.request({ method: "GET", path: "managed/alpha_user", query: { _queryFilter: 'userName eq "user1"' } })),
  "query every user": () => ok(idm.request({ method: "GET", path: "managed/alpha_user", query: { _queryFilter: "true", _fields: "userName" } })),
  "create, with an onCreate hook": () => ok(idm.request({ method: "POST", path: "managed/alpha_team", query: { _action: "create" }, body: { name: " t " } })),
  "fork the IDM emulator": () => idm.fork(),
  "fork the journey emulator": () => journey.fork(),
  "fork, then create a user": () => ok(put((next += 1), idm.fork())),
  "journey, one script": () => ok(login("one")),
  "journey, one script that queries": () => ok(login("idm")),
  "journey, ten scripts": () => ok(login("ten")),
};
for (const [label, step] of Object.entries(steps)) {
  for (let n = 0; n < WARMUP; n += 1) await step();
  const times: number[] = [];
  for (let n = 0; n < ROUNDS; n += 1) {
    const at = performance.now();
    await step();
    times.push(performance.now() - at);
  }
  times.sort((a, b) => a - b);
  console.log(`${label.padEnd(34)} median ${times[ROUNDS >> 1]!.toFixed(2)} ms  p90 ${times[Math.floor(ROUNDS * 0.9)]!.toFixed(2)} ms`);
}
await runner.close();
