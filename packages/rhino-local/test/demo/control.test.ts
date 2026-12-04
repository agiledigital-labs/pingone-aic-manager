/**
 * Issues and deploys driven through the real Driver on a pacer that stops at chosen virtual times
 * (as a presenter's click arrives). Nothing here re-states a rule: the journeys run, the records
 * are read back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RhinoRunner } from "../../src/runner.ts";
import { Driver } from "../../src/demo/driver.ts";
import { Issues, parseIssues } from "../../src/demo/issues.ts";
import { Deployments, parseProjects } from "../../src/demo/projects.ts";
import { JourneyConfig } from "../../src/journey/index.ts";
import type { JourneyConfigInput } from "../../src/journey/index.ts";
import { parseMix } from "../../src/demo/mix.ts";
import { SUCCESS_NODE_ID, FAILURE_NODE_ID } from "../../src/aic/constants.ts";
import { configInput, makeLiveEngine, MINUTE, mixJson, payload, Recording, scriptDoc, T0, triggerPacer } from "./rig.ts";
import type { LogRecord } from "../../src/logs/record.ts";
import { parseRfc3339Ns } from "../../src/logs/time.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

/** One journey per second, everyone answers well, nobody abandons, no other traffic. */
const steadyMix = (): Record<string, unknown> => {
  const m = mixJson({ perHour: 3600, abandon: 0, requests: [] }) as { journeys: Record<string, { steps: { answers: unknown[] }[] }> };
  (m.journeys["tree-a"] as { steps: { answers: unknown[] }[] }).steps[0]!.answers = [
    { label: "good", outcome: "success", share: 1, fill: { NameCallback: "{username}" } },
  ];
  return m as unknown as Record<string, unknown>;
};

type Snap = { started: number; succeeded: number; failed: number };

async function run(o: {
  mix?: Record<string, unknown>;
  input?: JourneyConfigInput;
  issues?: string;
  projects?: string;
  minutes: number;
  /** Actions at virtual minutes after T0; each gets the driver and may snapshot. */
  at: Record<string, (driver: Driver, snap: () => Snap) => void>;
}): Promise<{ records: LogRecord[]; snaps: Map<string, Snap>; driver: Driver; final: Snap }> {
  const input = o.input ?? configInput();
  const config = new JourneyConfig(input);
  const mixRaw = o.mix ?? steadyMix();
  const mix = parseMix(mixRaw);
  const deployments = o.projects === undefined ? undefined : new Deployments({ config, engine: {}, mix: mixRaw }, parseProjects(o.projects));
  const issues = o.issues === undefined ? undefined : new Issues(parseIssues(o.issues));
  const sink = new Recording();
  const snaps = new Map<string, Snap>();
  const ref = { driver: undefined as unknown as Driver };
  const snap = (): Snap => {
    const j = ref.driver.report().journeys;
    return { started: j.started, succeeded: j.succeeded, failed: j.failed };
  };
  const pacer = triggerPacer(
    T0,
    Object.entries(o.at).map(([minutes, action]) => ({
      at: T0 + BigInt(Math.round(Number(minutes) * 60_000)) * 1_000_000n,
      run: () => {
        snaps.set(minutes, snap());
        action(ref.driver, snap);
      },
    })),
  );
  const driver = new Driver({
    mix: deployments?.current().mix ?? mix,
    config,
    makeEngine: makeLiveEngine(runner),
    sink,
    pacer,
    seed: "control",
    ...(issues === undefined ? {} : { issues }),
    ...(deployments === undefined ? {} : { deployments }),
  });
  ref.driver = driver;
  await driver.run({ until: T0 + BigInt(o.minutes) * MINUTE });
  return { records: sink.records, snaps, driver, final: snap() };
}

const minuteOf = (r: LogRecord): number => Number((parseRfc3339Ns(r.timestamp) - T0) / 1_000_000n) / 60_000;

describe("deploying a project", () => {
  const broken = JSON.stringify({
    "tree-a-project": {
      label: "Tree A",
      states: [{ label: "Baseline" }, { id: "broken", label: "Check broken", scripts: { pass: scriptDoc("action.goTo('false');") } }],
    },
  });

  it("changes what runs for journeys that start after it, not for one in flight, and sliding back restores it", async () => {
    const r = await run({
      projects: broken,
      minutes: 8,
      at: {
        "2": (d) => d.deploy("tree-a-project", 1),
        "4": (d) => d.deploy("tree-a-project", "state-0"),
      },
    });
    const at2 = r.snaps.get("2") as Snap;
    const at4 = r.snaps.get("4") as Snap;
    // Baseline: everything that finishes succeeds.
    expect(at2.failed).toBe(0);
    expect(at2.succeeded).toBeGreaterThan(80);
    // Some journeys were in flight at the deploy (a callback round trip, then think time) ...
    expect(at2.succeeded).toBeLessThan(at2.started);
    // ... and they finished on the old definitions: between the deploy and 2 s later none failed
    // although they ran the check after the deploy; and none of those started after it succeeded.
    const during = { succeeded: at4.succeeded - at2.succeeded, failed: at4.failed - at2.failed };
    const inFlight = at2.started - at2.succeeded - at2.failed;
    expect(during.succeeded).toBe(inFlight);
    // Journeys started in the window all failed at the check (about 1 a second for 2 minutes).
    expect(during.failed).toBeGreaterThan(80);
    // Slid back: the same state as the baseline, journeys succeed again.
    const final = r.final;
    expect(final.succeeded - at4.succeeded).toBeGreaterThan(200);
    // Failures after the slide back are at most the journeys still in flight at it, which started
    // in the broken window and still run its definitions.
    const stillBroken = at4.started - at4.succeeded - at4.failed;
    expect(final.failed - at4.failed).toBeLessThanOrEqual(stillBroken);
  }, 120_000);

  it("writes the config-change records for each deploy, stamped at the deploy, and none for a no-op", async () => {
    const r = await run({
      projects: broken,
      minutes: 5,
      at: {
        "1": (d) => {
          d.deploy("tree-a-project", 1);
          d.deploy("tree-a-project", 1); // already there: nothing changed, nothing written
        },
        "3": (d) => d.deploy("tree-a-project", 0),
      },
    });
    const changes = r.records.filter((x) => x.source === "am-access" && String(payload(x)["http"]?.request?.path).includes("/scripts/"));
    // Two deploys of one script: the measured four records each (a phantom failed create, then the update).
    expect(changes).toHaveLength(8);
    const outcomes = changes.filter((x) => payload(x)["eventName"] === "AM-ACCESS-OUTCOME");
    expect(outcomes.map((x) => `${payload(x)["request"].operation}/${payload(x)["response"].status}`)).toEqual([
      "CREATE/FAILED",
      "UPDATE/SUCCESSFUL",
      "CREATE/FAILED",
      "UPDATE/SUCCESSFUL",
    ]);
    const first = changes.filter((x) => minuteOf(x) < 2);
    expect(first).toHaveLength(4);
    for (const x of first) expect(minuteOf(x)).toBeGreaterThan(1);
    const p = payload(outcomes[1] as LogRecord);
    expect(p["component"]).toBe("Script");
    expect(p["http"].request).toMatchObject({ method: "PUT", path: "https://tenant.example.com/am/json/realms/root/realms/alpha/scripts/pass" });
    expect(p["userId"]).toMatch(/^id=[0-9a-f-]{36},ou=user,ou=am-config$/);
    expect(p["realm"]).toBe("/alpha");
  }, 120_000);
});

describe("an issue toggled live", () => {
  const nodeFails = JSON.stringify({ "check-down": { label: "Check failing", kind: "node-fails", node: "check", share: 1 } });

  it("changes outcomes while on and restores them when off", async () => {
    const r = await run({
      issues: nodeFails,
      minutes: 8,
      at: {
        "2": (d) => d.setIssue("check-down", true),
        "4": (d) => d.setIssue("check-down", false),
      },
    });
    const a = r.snaps.get("2") as Snap;
    const b = r.snaps.get("4") as Snap;
    expect(a.failed).toBe(0);
    expect(b.failed - a.failed).toBeGreaterThan(80);
    // After it is off the count of failures stops growing, bar journeys already past their start.
    expect(r.final.failed - b.failed).toBeLessThanOrEqual(b.started - b.succeeded - b.failed);
    expect(r.final.succeeded - b.succeeded).toBeGreaterThan(200);
  }, 120_000);

  it("turns itself off after forMinutes of virtual time", async () => {
    const r = await run({
      issues: nodeFails,
      minutes: 8,
      at: { "2": (d) => d.setIssue("check-down", true, 60_000_000_000n) },
    });
    const a = r.snaps.get("2") as Snap;
    const failedByEnd = r.final.failed - a.failed;
    // One virtual minute of failures: about 60, not the six minutes that remained.
    expect(failedByEnd).toBeGreaterThan(40);
    expect(failedByEnd).toBeLessThan(100);
    const view = r.driver.issues?.view(T0 + 8n * MINUTE)[0];
    expect(view?.on).toBe(false);
    const during = r.driver.issues?.view(T0 + 2n * MINUTE + 30_000_000_000n)[0];
    expect(during).toMatchObject({ on: true, since: T0 + 2n * MINUTE, until: T0 + 3n * MINUTE });
  }, 120_000);

  it("a template issue writes its records only while on", async () => {
    const r = await run({
      issues: JSON.stringify({ deploy: { label: "Deploy error", kind: "template", stream: "am-core", text: "deploy failed for <*>", per_hour: 1200 } }),
      minutes: 6,
      at: { "2": (d) => d.setIssue("deploy", true), "4": (d) => d.setIssue("deploy", false) },
    });
    const hits = r.records.filter((x) => x.source === "am-core" && String(payload(x)["message"]).startsWith("deploy failed for "));
    expect(hits.length).toBeGreaterThan(20);
    for (const x of hits) {
      expect(minuteOf(x)).toBeGreaterThanOrEqual(2);
      expect(minuteOf(x)).toBeLessThan(4);
    }
  }, 120_000);

  it("a surge issue brings requests from its network only while on", async () => {
    const r = await run({
      issues: JSON.stringify({ surge: { label: "New network", kind: "surge", network: "203.0.113.0/24", per_hour: 1200 } }),
      minutes: 6,
      at: { "2": (d) => d.setIssue("surge", true), "4": (d) => d.setIssue("surge", false) },
    });
    const hits = r.records.filter((x) => String(payload(x)["client"]?.ip ?? "").startsWith("203.0.113."));
    expect(hits.length).toBeGreaterThan(40);
    for (const x of hits) {
      expect(minuteOf(x)).toBeGreaterThanOrEqual(2);
      expect(minuteOf(x)).toBeLessThan(4);
    }
  }, 120_000);
});

describe("an http issue", () => {
  const smsInput = (afterCall = ""): JourneyConfigInput => ({
    realm: "alpha",
    trees: {
      "tree-a": {
        entryNodeId: "call",
        nodes: { call: { nodeType: "ScriptedDecisionNode", displayName: "Call", connections: { true: SUCCESS_NODE_ID, false: FAILURE_NODE_ID } } },
      },
    },
    nodes: { ScriptedDecisionNode: { call: { script: "sms", outcomes: ["true", "false"] } } },
    scripts: {
      sms: scriptDoc(
        `nodeState.putShared('username','user1');var r=httpClient.send('https://sms-provider.example.com/send',{method:'POST'}).get();${afterCall}if(r.status===200){action.goTo('true');}else{action.goTo('false');}`,
      ),
    },
  });
  const smsMix = (responses: readonly unknown[] = [{ share: 1, status: 200 }]): Record<string, unknown> => ({
    version: 1,
    tenant: { host: "tenant.example.com" },
    journeys: {
      "tree-a": {
        rate: { perHour: 3600 },
        users: { count: 50, domain: "example.com" },
        networks: [{ cidr: "198.51.100.0/24", share: 1 }],
        latencyMs: { medianMs: 30, p95Ms: 90 },
        http: [{ match: "^https://sms-provider\\.example\\.com/", responses }],
      },
    },
    requests: [],
  });
  const issues = JSON.stringify({
    "sms-provider": {
      label: "SMS provider failing",
      kind: "http",
      match: "^https://sms-provider\\.example\\.com/",
      responses: [{ share: 1, status: 503 }],
      addLatencyMs: 800,
    },
  });

  it("replaces the response and adds latency while on, and the mix answers again when off", async () => {
    const r = await run({
      input: smsInput(),
      mix: smsMix(),
      issues,
      minutes: 6,
      at: { "2": (d) => d.setIssue("sms-provider", true), "4": (d) => d.setIssue("sms-provider", false) },
    });
    // Classify every outcome by its request's scheduled time. Some responses can still be
    // in flight at a toggle, and a retry can start in a different window from its parent.
    const attemptMinutes = new Map(r.records.filter((x) => payload(x)["eventName"] === "AM-ACCESS-ATTEMPT")
      .map((x) => [payload(x)["transactionId"], minuteOf(x)]));
    const outcomes = r.records
      .filter((x) => payload(x)["eventName"] === "AM-ACCESS-OUTCOME")
      .map((x) => ({ minute: attemptMinutes.get(payload(x)["transactionId"])!, ...payload(x)["response"] }));
    const before = outcomes.filter((x) => x.minute < 2);
    const during = outcomes.filter((x) => x.minute >= 2 && x.minute < 4);
    const after = outcomes.filter((x) => x.minute >= 4);
    expect(before.length).toBeGreaterThan(100);
    expect(during.length).toBeGreaterThan(100);
    expect(after.length).toBeGreaterThan(100);
    expect(during).toHaveLength(r.final.failed);
    for (const x of during) {
      expect(x.status).toBe("FAILED");
      expect(Number(x.elapsedTime)).toBeGreaterThanOrEqual(800);
    }
    for (const x of [...before, ...after]) {
      expect(x.status).toBe("SUCCESSFUL");
      expect(Number(x.elapsedTime)).toBeLessThan(800);
    }
  }, 120_000);

  it("sets the whole failure rate and preserves the mix's relative weights for the two 200 responses", async () => {
    const { records, final } = await run({
      input: smsInput("logger.error('sample ' + (r.status === 200 ? r.json().answer : r.status));"),
      mix: smsMix([
        { share: 2, status: 200, body: { answer: "a" } },
        { share: 6, status: 200, body: { answer: "b" } },
        { share: 1, status: 503 },
        { share: 1, status: 429 },
      ]),
      issues: JSON.stringify({ sms: { label: "SMS failure rate", kind: "http", match: "/send$", rate: { status: 503, body: "", default: 0.1, mixMatch: "^https://sms-provider\\.example\\.com/" } } }),
      minutes: 24,
      at: {
        "0": (d) => d.setIssue("sms", true, undefined, 0.3),
        "12": (d) => d.setIssue("sms", true, 5n * MINUTE, 0),
        "22": (d) => d.setIssue("sms", true, undefined, 1),
      },
    });
    const samples = (from: number, to: number): string[] => records
      .filter((r) => minuteOf(r) >= from && minuteOf(r) < to)
      .map((r) => String(payload(r)["message"] ?? ""))
      .filter((m) => m.startsWith("sample "));
    const active = samples(0, 12);
    const failures = active.filter((m) => m === "sample 503").length;
    const a = active.filter((m) => m === "sample a").length;
    const b = active.filter((m) => m === "sample b").length;
    expect(active.length).toBeGreaterThan(600);
    expect(active.length).toBe(a + b + failures);
    expect(Math.abs(failures / active.length - 0.3)).toBeLessThan(0.05);
    expect(Math.abs(a / (a + b) - 0.25)).toBeLessThan(0.06);
    expect(samples(12, 17).length).toBeGreaterThan(200);
    expect(new Set(samples(12, 17))).toEqual(new Set(["sample a", "sample b"]));
    expect(new Set(samples(17, 22))).toEqual(new Set(["sample a", "sample b", "sample 503", "sample 429"]));
    expect(samples(22, 24).length).toBeGreaterThan(80);
    expect(new Set(samples(22, 24))).toEqual(new Set(["sample 503"]));
    expect(final.succeeded + final.failed).toBe(final.started);
  }, 120_000);
});
