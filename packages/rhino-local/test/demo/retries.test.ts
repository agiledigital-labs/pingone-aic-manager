import { afterAll, beforeAll, expect, it } from "vitest";
import { FAILURE_NODE_ID } from "../../src/aic/constants.ts";
import { parseBreaks } from "../../src/demo/breaks.ts";
import { startControlServer } from "../../src/demo/control.ts";
import { Driver } from "../../src/demo/driver.ts";
import { Issues, parseIssues } from "../../src/demo/issues.ts";
import { hourOfWeek, parseMix } from "../../src/demo/mix.ts";
import { Deployments, parseProjects } from "../../src/demo/projects.ts";
import { finalReport } from "../../src/demo/summary.ts";
import { JourneyConfig } from "../../src/journey/index.ts";
import type { LogRecord } from "../../src/logs/record.ts";
import { formatRfc3339Ns } from "../../src/logs/time.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { canon, configInput, HOUR, makeLiveEngine, MINUTE, payload, Recording, runDriver, scriptDoc, T0, triggerPacer, ts } from "./rig.ts";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });

const SECOND = 1_000_000_000n;
const SEED = "retry-a"; // At 60 per hour, one arrival in the first minute (at ~10.8 s).
const REPEAT = { weights: [0, 0, 0, 1], delaySeconds: [10, 10] };
const NETWORK = [{ cidr: "198.51.100.0/24", share: 1 }];
const failures = new JourneyConfig({
  realm: "alpha", trees: { "tree-a": { entryNodeId: FAILURE_NODE_ID, nodes: {} } }, nodes: {}, scripts: {},
});
const access = (records: LogRecord[]) => records.filter((r) => payload(r)["eventName"] === "AM-ACCESS-ATTEMPT");

function mixInput(retries?: unknown, many = false) {
  const hours = Array<number>(168).fill(0);
  hours[hourOfWeek(T0).week] = 1800;
  return {
    version: 1,
    retries,
    journeys: {
      "tree-a": {
        rate: many ? { byHourOfWeek: hours } : { perHour: 60 },
        latencyMs: { medianMs: 1, p95Ms: 1 },
        networks: NETWORK,
        users: { count: 1_000_000 },
        userAgents: ["Example Desktop", "Example Mobile"],
        request: { query: { visitor: "{username}" } },
        steps: [{ thinkSeconds: [0, 0], answers: [
          { share: 2, outcome: "success", fill: { NameCallback: "{username}" } },
          { share: 1, outcome: "success", fill: { NameCallback: "user-literal" } },
        ] }],
        http: [{ match: "/check$", responses: [{ share: 1, status: 200 }] }],
      },
    },
  };
}
const mix = (retries?: unknown, many = false) => parseMix(mixInput(retries, many));

function recoveryConfig(loginPrompt?: string) {
  const input = configInput(loginPrompt);
  return { ...input, scripts: { ...input.scripts, pass: scriptDoc(`
    auditEntryDetail = { userHandle: nodeState.get('username') };
    var reply = httpClient.send('https://service.example.com/check').get();
    action.goTo(reply.ok ? 'true' : 'false');
  `) } };
}

function outage() {
  const issues = new Issues(parseIssues(JSON.stringify({
    "check-down": { kind: "http", label: "Service unavailable", match: "/check$", rate: { status: 503, default: 1 } },
  })));
  issues.set("check-down", true, T0, 20n * SECOND);
  return issues;
}

async function recover(concurrency = 8) {
  const config = new JourneyConfig(recoveryConfig());
  const issues = outage();
  return runDriver(runner, { mix: mix(REPEAT), config, issues, seed: SEED, duration: MINUTE, concurrency });
}

it("retries the same sign-in after a 503, starts a new transaction, and stops after recovery", async () => {
  const { records, report } = await recover();
  expect(report.journeys).toMatchObject({ started: 2, retries: 1, failed: 1, succeeded: 1 });
  expect(report.byTree["tree-a"]?.retries).toBe(1);
  const requests = access(records);
  expect(requests).toHaveLength(4);
  const first = payload(requests[0]!);
  for (const record of records.filter((r) => r.source === "am-access")) {
    const p = payload(record);
    expect(p["client"].ip).toBe(first["client"].ip);
    expect(p["http"].request.headers["x-forwarded-for"]).toEqual([first["client"].ip]);
    expect(p["http"].request.headers["user-agent"]).toEqual(first["http"].request.headers["user-agent"]);
  }
  expect(new Set(requests.map((r) => payload(r)["transactionId"])).size).toBe(4);
  expect(ts(requests[2]!) - ts(requests[1]!)).toBe(10n * SECOND + 1_000_000n);

  const checks = records.filter((r) => {
    const p = payload(r);
    return p["eventName"] === "AM-NODE-LOGIN-COMPLETED" && p["entries"][0].info.nodeId === "check";
  }).map((r) => payload(r)["entries"][0].info);
  expect(checks.map((i) => i.nodeOutcome)).toEqual(["false", "true"]);
  // With this seed the initial answer supplies the literal and the retry draws the placeholder.
  // A fresh answer draw must preserve the submitted name from the initial attempt.
  for (const check of checks) expect(check.nodeExtraLogging).toEqual({ auditInfo: { userHandle: "user-literal" } });
}, 30_000);

it.each([
  { name: "the default login prompt after a nickname page", initialPrompt: "User Name", prompt: "  uSeR NaMe  " },
  { name: "a configured login after a registration name", initialPrompt: "User Name", prompt: "  ACCOUNT Handle  ", deployedPrompt: " Account handle ", registration: true },
  { name: "Name without a mix setting after a nickname page", initialPrompt: "Name", prompt: "Name", misses: 1 },
  { name: "Name with a mix setting after a nickname page", initialPrompt: "Name", prompt: "Name", loginPrompt: "Name" },
])("reports retry login handling for $name", async ({ initialPrompt, prompt, loginPrompt, deployedPrompt, registration, misses = 0 }) => {
  const input = recoveryConfig(initialPrompt);
  const config = new JourneyConfig(input);
  const base = mixInput(REPEAT);
  const current = { ...base, journeys: { "tree-a": { ...base.journeys["tree-a"], ...(loginPrompt === undefined ? {} : { loginPrompt }) } } };
  const tree = input.trees["tree-a"]!;
  const deployed = new Deployments({ config, engine: {}, mix: current }, parseProjects(JSON.stringify({
    login: { label: "Login", states: [{ label: "Baseline" }, {
      label: "Move login",
      trees: { "tree-a": { ...tree, entryNodeId: "intro", nodes: { ...tree.nodes,
        intro: { nodeType: "ScriptedDecisionNode", connections: { continue: "login" } },
      } } },
      nodes: { ScriptedDecisionNode: { intro: { script: "intro", outcomes: ["continue"] } } },
      scripts: {
        intro: scriptDoc(`
          if (callbacks.isEmpty()) {
            callbacksBuilder.nameCallback('Preferred nickname');
          } else {
            auditEntryDetail = { nickname: String(callbacks.getNameCallbacks().get(0)) };
            action.goTo('continue');
          }
        `),
        ask: scriptDoc(`
          if (callbacks.isEmpty()) {
            ${registration ? "callbacksBuilder.nameCallback('Full name');" : "callbacksBuilder.textOutputCallback(0,'Sign in');"}
            callbacksBuilder.nameCallback(${JSON.stringify(prompt)});
          } else {
            var names = callbacks.getNameCallbacks();
            ${registration ? "auditEntryDetail = { fullName: String(names.get(0)) };" : ""}
            nodeState.putShared('username', String(names.get(${registration ? 1 : 0})));
            action.goTo('true');
          }
        `),
      },
      mix: { journeys: { "tree-a": {
        ...(deployedPrompt === undefined ? {} : { loginPrompt: deployedPrompt }),
        steps: [
          { thinkSeconds: [0, 0], answers: [{ share: 1, outcome: "success", fill: ["Preferred example"] }] },
          { thinkSeconds: [0, 0], answers: [
            { share: 1, outcome: "success", fill: [registration ? "Example Name" : null, "{username}"] },
            { share: 1, outcome: "success", fill: [registration ? "Example Name" : null, "user-alternative"] },
          ] },
        ],
      } } },
    }] },
  })));
  const sink = new Recording();
  const pacer = triggerPacer(T0, [{ at: T0 + 20n * SECOND, run: () => { driver.deploy("login", 1); } }]);
  const driver = new Driver({ mix: deployed.current().mix, config, deployments: deployed, makeEngine: makeLiveEngine(runner), sink, pacer, seed: SEED, issues: outage() });
  const report = await driver.run({ until: T0 + MINUTE });
  expect(report.journeys).toMatchObject({ started: 2, retries: 1, retryLoginPromptMisses: misses, failed: 1, succeeded: 1 });
  expect(report.byTree["tree-a"]?.retryLoginPromptMisses).toBe(misses);
  const nodes = sink.records.filter((r) => payload(r)["eventName"] === "AM-NODE-LOGIN-COMPLETED")
    .map((r) => payload(r)["entries"][0].info);
  const checks = nodes.filter((i) => i.nodeId === "check");
  expect(checks.map((i) => i.nodeOutcome)).toEqual(["false", "true"]);
  expect(checks.map((i) => i.nodeExtraLogging.auditInfo.userHandle)).toEqual(["user-literal", misses === 0 ? "user-literal" : "user-alternative"]);
  expect(nodes.find((i) => i.nodeId === "intro").nodeExtraLogging.auditInfo).toEqual({ nickname: "Preferred example" });
  if (registration) {
    expect(nodes.filter((i) => i.nodeId === "login").at(-1).nodeExtraLogging.auditInfo).toEqual({ fullName: "Example Name" });
  }
  const authenticate = access(sink.records).filter((r) => payload(r)["http"].request.path.endsWith("/authenticate"));
  expect(authenticate).toHaveLength(5);
  if (misses > 0) {
    expect(finalReport(report)).toContain("finished retries without a matching login prompt 1");
    const server = await startControlServer({ driver, clock: pacer, port: 0 });
    try {
      const response = await fetch(`${server.url}/control/state`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ driver: { retries: 1, retryLoginPromptMisses: 1 } });
    } finally {
      await server.close();
    }
  }
}, 30_000);

it("reproduces failed and retried records with the same seed at different concurrency", async () => {
  const first = await recover(1);
  const next = await recover(16);
  expect(first.report.journeys.retries).toBe(1);
  expect(canon(next.records)).toEqual(canon(first.records));
}, 30_000);

it("draws the default retry distribution once per visitor during a total failure", async () => {
  // The terminal Failure node refuses every attempt. Arrivals stop after one hour, so all the
  // remaining retry delays fit in the following 21 minutes at the default maximum of 120 s each.
  const { records, report } = await runDriver(runner, { config: failures, mix: mix(undefined, true), duration: HOUR + 21n * MINUTE, seed: SEED });
  const visits = new Map<string, bigint[]>();
  for (const r of access(records)) {
    const p = payload(r);
    const key = `${p["client"].ip}/${p["http"].request.queryParameters.visitor[0]}`;
    const times = visits.get(key) ?? [];
    times.push(ts(r));
    visits.set(key, times);
  }
  expect(visits.size).toBeGreaterThan(1600);
  expect(report.journeys.started - report.journeys.retries).toBe(visits.size);
  expect(report.journeys.failed).toBe(report.journeys.started);
  const histogram = Array<number>(11).fill(0);
  for (const times of visits.values()) {
    expect(times.length).toBeLessThanOrEqual(11);
    histogram[times.length - 1]!++;
    for (let i = 1; i < times.length; ++i) {
      const delay = times[i]! - times[i - 1]! - 1_000_000n;
      expect(delay).toBeGreaterThanOrEqual(10n * SECOND);
      expect(delay).toBeLessThanOrEqual(120n * SECOND);
    }
  }
  const probabilities = [0.08, 0.10, 0.17, 0.25, 0.15, 0.10, 0.06, 0.04, 0.025, 0.015, 0.01];
  for (const [i, p] of probabilities.entries()) {
    expect(Math.abs(histogram[i]! - visits.size * p)).toBeLessThan(4 * Math.sqrt(visits.size * p * (1 - p)));
  }
}, 60_000);

it("does not retry when the configured draw is zero", async () => {
  const { records, report } = await runDriver(runner, { mix: mix({ weights: [1] }), config: failures, seed: SEED, duration: MINUTE });
  expect(access(records)).toHaveLength(1);
  expect(report.journeys).toMatchObject({ started: 1, retries: 0, failed: 1 });
});

it("retries an authenticate request that fails before the engine runs", async () => {
  const breaks = parseBreaks(JSON.stringify([{
    from: formatRfc3339Ns(T0), to: formatRfc3339Ns(T0 + 20n * SECOND),
    kind: "endpoint", path: "/am/json/realms/root/realms/alpha/authenticate", share: 1,
  }]));
  const { report } = await runDriver(runner, { mix: mix({ weights: [0, 1], delaySeconds: [10, 10] }), config: failures, breaks, seed: SEED, duration: MINUTE });
  expect(report.journeys).toMatchObject({ started: 2, retries: 1, brokenByEndpoint: 1, failed: 1 });
});
