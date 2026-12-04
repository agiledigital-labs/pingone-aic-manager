/** The control API over real HTTP, against a real Driver on a real clock file. */
import { request } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RhinoRunner } from "../../src/runner.ts";
import { clockPacer, Driver, manualPacer } from "../../src/demo/driver.ts";
import { startControlServer, type ControlServer } from "../../src/demo/control.ts";
import { Issues, parseIssues } from "../../src/demo/issues.ts";
import { Deployments, parseProjects } from "../../src/demo/projects.ts";
import { fileClock, realClock } from "../../src/logs/clock.ts";
import { formatRfc3339Ns, parseRfc3339Ns } from "../../src/logs/time.ts";
import { JourneyConfig } from "../../src/journey/index.ts";
import { configInput, makeLiveEngine, mixJson, Recording, scriptDoc, T0 } from "./rig.ts";

let runner: RhinoRunner;
const dir = mkdtempSync(join(tmpdir(), "control-api-"));
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
  rmSync(dir, { recursive: true, force: true });
});

const projects = JSON.stringify({
  login: { label: "Login", description: "the login journey", states: [{ label: "Baseline" }, { id: "broken", label: "Check broken", scripts: { pass: scriptDoc("action.goTo('false');") } }] },
});
const issues = JSON.stringify({
  "check-down": { label: "Check failing", description: "the second check fails", kind: "node-fails", node: "check", share: 1 },
  "service-rate": { label: "Service failure rate", kind: "http", match: "/validate$", rate: { status: 503, default: 0.1 } },
});

const serviceMix = (responses = [{ status: 200, share: 2 }, { status: 503, share: 0.002 }]): unknown =>
  mixJson({ perHour: 3600, abandon: 0, requests: [], http: [{ match: "/validate$", responses }] });

function build(opts: { pacer?: ReturnType<typeof manualPacer> | ReturnType<typeof clockPacer>; sink?: Recording; mix?: unknown; projects?: string } = {}) {
  const config = new JourneyConfig(configInput());
  const mixRaw = opts.mix ?? serviceMix();
  const deployments = new Deployments({ config, engine: {}, mix: mixRaw }, parseProjects(opts.projects ?? projects));
  return new Driver({
    mix: deployments.current().mix,
    config,
    makeEngine: makeLiveEngine(runner),
    sink: opts.sink ?? new Recording(),
    pacer: opts.pacer ?? manualPacer(T0),
    seed: "api",
    issues: new Issues(parseIssues(issues)),
    deployments,
  });
}

let fileCounter = 0;
function clockFile(rate: number): string {
  const path = join(dir, `clock-${fileCounter++}.json`);
  writeFileSync(path, JSON.stringify({ real_origin: formatRfc3339Ns(BigInt(Date.now()) * 1_000_000n), virtual_origin: formatRfc3339Ns(T0), rate }));
  return path;
}

// The API's JSON is read field by field in the assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function call(server: ControlServer, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Json, headers: res.headers };
}

describe("GET /control/state and the PUT routes", () => {
  it("refuses a startup mix with no positive-weight non-failure response", () => {
    expect(() => build({ mix: serviceMix([{ status: 200, share: 0 }, { status: 503, share: 1 }]) }))
      .toThrow('issues["service-rate"].rate: mix.journeys["tree-a"].http[0] ("/validate$") needs a positive-weight response below HTTP 400');
  });

  it("reports the live mix baseline and refuses a deploy that would leave no eligible responses", async () => {
    const projectFile = JSON.stringify({ login: { label: "Login", states: [
      { label: "Baseline" },
      { label: "Flaky", mix: { journeys: { "tree-a": { http: [{ match: "/validate$", responses: [{ status: 200, share: 9 }, { status: 503, share: 1 }] }] } } } },
      { label: "Down", mix: { journeys: { "tree-a": { http: [{ match: "/validate$", responses: [{ status: 503, share: 1 }] }] } } } },
    ] } });
    const server = await startControlServer({ driver: build({ projects: projectFile }), clock: fileClock(clockFile(0)), port: 0 });
    try {
      const get = async (): Promise<Json> => (await call(server, "GET", "/control/state")).body;
      expect((await get()).issues["service-rate"].baselineRate).toBeCloseTo(0.002 / 2.002);
      expect((await call(server, "PUT", "/control/projects/login", { state: 1 })).status).toBe(200);
      expect((await get()).issues["service-rate"].baselineRate).toBe(0.1);
      const refused = await call(server, "PUT", "/control/projects/login", { state: 2 });
      expect(refused.status).toBe(422);
      expect(refused.body.error).toContain('issues["service-rate"].rate: mix.journeys["tree-a"].http[0]');
      expect((await get()).projects.login.current).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("reports a rate and its default, and refuses invalid rate requests without changing state", async () => {
    const clock = fileClock(clockFile(0));
    const server = await startControlServer({ driver: build(), clock, port: 0 });
    const path = "/control/issues/service-rate";
    try {
      expect((await call(server, "GET", "/control/state")).body.issues["service-rate"]).toMatchObject({ on: false, rate: 0.1, defaultRate: 0.1 });
      expect((await call(server, "PUT", path, { on: true, rate: 0, forMinutes: 5 })).body.issue).toMatchObject({ on: true, rate: 0, defaultRate: 0.1, until: formatRfc3339Ns(T0 + 300_000_000_000n) });
      for (const rate of [-0.1, 1.1, "0.3", null]) {
        expect(await call(server, "PUT", path, { on: true, rate })).toMatchObject({ status: 400, body: { error: "rate must be a number from 0 to 1" } });
      }
      expect((await call(server, "PUT", path, { on: false, rate: 0.1 })).status).toBe(400);
      expect((await call(server, "PUT", "/control/issues/check-down", { on: true, rate: 0.1 })).status).toBe(400);
      expect((await call(server, "GET", "/control/state")).body.issues["service-rate"]).toMatchObject({ on: true, rate: 0 });
      expect((await call(server, "PUT", path, { on: false })).body.issue).toMatchObject({ on: false, rate: 0.1 });
      expect((await call(server, "PUT", path, { on: true })).body.issue).toMatchObject({ on: true, rate: 0.1 });
    } finally {
      await server.close();
    }
  });

  it("reports the clock, projects, issues and driver, and applies each change", async () => {
    const path = clockFile(60);
    const clock = fileClock(path);
    const driver = build();
    const server = await startControlServer({ driver, clock, port: 0 });
    try {
      const s0 = (await call(server, "GET", "/control/state")).body;
      expect(s0.clock).toMatchObject({ rate: 60, paused: false, file: path });
      expect(parseRfc3339Ns(s0.clock.virtualNow)).toBeGreaterThanOrEqual(T0);
      expect(s0.projects.login).toEqual({
        label: "Login",
        description: "the login journey",
        states: [{ id: "state-0", label: "Baseline" }, { id: "broken", label: "Check broken" }],
        current: 0,
        changedAt: null,
        deploy: "rest",
        deploying: null,
      });
      expect(s0.issues["check-down"]).toEqual({ label: "Check failing", description: "the second check fails", kind: "node-fails", on: false });
      expect(s0.driver).toMatchObject({ started: 0, retries: 0, finished: { succeeded: 0, failed: 0, abandoned: 0, brokenByEndpoint: 0 }, errored: 0, recordsPerMinute: 0 });

      // A state by index, then by id; refusals.
      expect((await call(server, "PUT", "/control/projects/login", { state: 1 })).body).toMatchObject({ project: "login", from: 0, to: 1, changed: 1 });
      expect((await call(server, "GET", "/control/state")).body.projects.login).toMatchObject({ current: 1 });
      expect((await call(server, "PUT", "/control/projects/login", { state: "state-0" })).body).toMatchObject({ from: 1, to: 0 });
      expect((await call(server, "PUT", "/control/projects/login", { state: "broken" })).body).toMatchObject({ to: 1 });
      expect((await call(server, "PUT", "/control/projects/login", { state: 5 })).status).toBe(404);
      expect((await call(server, "PUT", "/control/projects/nope", { state: 0 })).status).toBe(404);
      expect((await call(server, "PUT", "/control/projects/login", {})).status).toBe(400);

      // Issues, with forMinutes (virtual).
      const on = await call(server, "PUT", "/control/issues/check-down", { on: true, forMinutes: 10 });
      expect(on.status).toBe(200);
      expect(on.body.issue).toMatchObject({ on: true });
      expect(parseRfc3339Ns(on.body.issue.until) - parseRfc3339Ns(on.body.issue.since)).toBe(600_000_000_000n);
      expect((await call(server, "PUT", "/control/issues/check-down", { on: false })).body.issue.on).toBe(false);
      expect((await call(server, "PUT", "/control/issues/nope", { on: true })).status).toBe(404);
      expect((await call(server, "PUT", "/control/issues/check-down", { on: "yes" })).status).toBe(400);
      expect((await call(server, "PUT", "/control/issues/check-down", { on: false, forMinutes: 5 })).status).toBe(400);
      expect((await call(server, "PUT", "/control/issues/check-down", { on: true, forMinutes: -1 })).status).toBe(400);

      expect((await call(server, "GET", "/control/nope")).status).toBe(404);
      expect((await call(server, "POST", "/control/clock", {})).status).toBe(405);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("changes the clock file continuously: no jump at a speed change, frozen while paused, resumed at the last rate", async () => {
    const path = clockFile(60);
    const clock = fileClock(path);
    const server = await startControlServer({ driver: build(), clock, port: 0 });
    const now = async (): Promise<bigint> => parseRfc3339Ns((await call(server, "GET", "/control/state")).body.clock.virtualNow);
    try {
      const before = await now();
      const r = await call(server, "PUT", "/control/clock", { rate: 6000 });
      expect(r.body.clock).toMatchObject({ rate: 6000, paused: false });
      const after = await now();
      // 100x faster must not jump: the instant of change is a few ms of real time either side.
      expect(after).toBeGreaterThanOrEqual(before);
      expect(after - before).toBeLessThan(5n * 60_000_000_000n);
      expect(JSON.parse(readFileSync(path, "utf8")).rate).toBe(6000);

      const paused = await call(server, "PUT", "/control/clock", { paused: true });
      expect(paused.body.clock).toMatchObject({ rate: 0, paused: true });
      const p1 = await now();
      await new Promise((r) => setTimeout(r, 250));
      expect(await now()).toBe(p1);

      const resumed = await call(server, "PUT", "/control/clock", { paused: false });
      expect(resumed.body.clock).toMatchObject({ rate: 6000, paused: false });
      await new Promise((r) => setTimeout(r, 100));
      expect(await now()).toBeGreaterThan(p1);
      // Rate 0 pauses the same way, and a later {paused:false} still remembers 6000.
      await call(server, "PUT", "/control/clock", { rate: 0 });
      expect((await call(server, "PUT", "/control/clock", { paused: false })).body.clock.rate).toBe(6000);

      expect((await call(server, "PUT", "/control/clock", { rate: -1 })).status).toBe(400);
      expect((await call(server, "PUT", "/control/clock", { rate: "fast" })).status).toBe(400);
      expect((await call(server, "PUT", "/control/clock", {})).status).toBe(400);
      expect((await call(server, "PUT", "/control/clock", { rate: 1, paused: true })).status).toBe(400);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("refuses a clock change when no clock file is in use", async () => {
    const server = await startControlServer({ driver: build(), clock: realClock(), port: 0 });
    try {
      const r = await call(server, "PUT", "/control/clock", { rate: 2 });
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/no clock file/);
      expect((await call(server, "GET", "/control/state")).body.clock).toMatchObject({ rate: 1, paused: false, file: null });
    } finally {
      await server.close();
    }
  });
});

describe("deploying by promotion", () => {
  const promoted = JSON.stringify({
    $defaults: { deploy: "promotion" },
    login: { label: "Login", states: [{ label: "Baseline" }, { id: "broken", label: "Check broken", scripts: { pass: scriptDoc("action.goTo('false');") } }] },
  });

  it("shows the deploy in progress in the state, and refuses a second request with a 409 that says why", async () => {
    const driver = build({ projects: promoted });
    const server = await startControlServer({ driver, clock: fileClock(clockFile(60)), port: 0 });
    try {
      const login = async () => (await call(server, "GET", "/control/state")).body.projects.login;
      expect(await login()).toMatchObject({ deploy: "promotion", deploying: null, current: 0 });
      const put = await call(server, "PUT", "/control/projects/login", { state: "broken" });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({ project: "login", from: 0, to: 1, changed: 1 });
      expect(parseRfc3339Ns(put.body.promotion.switchesAt)).toBeLessThan(parseRfc3339Ns(put.body.promotion.endsAt));
      // Not live yet: the promotion has only been started.
      expect(await login()).toMatchObject({ current: 0, changedAt: null, deploying: { to: 1, stage: "locking" } });
      expect(typeof (await login()).deploying.since).toBe("string");
      const again = await call(server, "PUT", "/control/projects/login", { state: 0 });
      expect(again.status).toBe(409);
      expect(again.body.error).toMatch(/promotion of project "login" to state "broken" is in progress \(locking\)/);
    } finally {
      await server.close();
    }
  }, 30_000);
});

describe("loopback only", () => {
  it("answers CORS preflights and actual requests for loopback origins only, and a foreign Host or Origin is refused", async () => {
    const server = await startControlServer({ driver: build(), clock: realClock(), port: 0 });
    try {
      const pre = await fetch(`${server.url}/control/clock`, { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "PUT" } });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
      expect(pre.headers.get("access-control-allow-methods")).toMatch(/PUT/);
      const ok = await call(server, "GET", "/control/state", undefined, { origin: "http://127.0.0.1:3000" });
      expect(ok.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:3000");
      const evil = await call(server, "PUT", "/control/issues/check-down", { on: true }, { origin: "https://evil.example.com" });
      expect(evil.status).toBe(403);
      expect(evil.headers.get("access-control-allow-origin")).toBeNull();
      expect((await call(server, "GET", "/control/state")).body.issues["check-down"].on).toBe(false); // the refused PUT did nothing
      // A rebound DNS name reaches this socket with its own Host.
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: server.port, path: "/control/state", headers: { host: "rebound.example.com" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(403);
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
    } finally {
      await server.close();
    }
  });
});

describe("a running driver follows the clock the API changes", () => {
  it("stops writing records when paused and carries on when resumed, with no journey started or record stamped past the pause", async () => {
    const path = clockFile(60);
    const clock = fileClock(path);
    const sink = new Recording();
    const driver = build({ pacer: clockPacer(clock), sink });
    const server = await startControlServer({ driver, clock, port: 0 });
    const stop = new AbortController();
    const running = driver.run({ signal: stop.signal });
    const state = async () => (await call(server, "GET", "/control/state")).body;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      await expect.poll(async () => (await state()).driver.started, { timeout: 10_000 }).toBeGreaterThan(10);
      await expect.poll(async () => (await state()).driver.recordsPerMinute, { timeout: 10_000 }).toBeGreaterThan(0);

      const pausedAt = parseRfc3339Ns((await call(server, "PUT", "/control/clock", { paused: true })).body.clock.virtualNow);
      // A driver that was behind may still be catching up on events that were already due: wait
      // for it to go quiet, then it must stay quiet.
      let last = -1;
      for (let i = 0; i < 40 && sink.records.length !== last; i++) {
        last = sink.records.length;
        await sleep(400);
      }
      const frozen = (await state()).driver;
      await sleep(900);
      const still = (await state()).driver;
      expect(still.started).toBe(frozen.started);
      expect(still.records).toBe(frozen.records);
      // Nothing was started after the pause: every record is from at or before it (plus the
      // fractions of a second one request's records span).
      const latest = sink.records.reduce((m, r) => (parseRfc3339Ns(r.timestamp) > m ? parseRfc3339Ns(r.timestamp) : m), 0n);
      expect(latest).toBeLessThanOrEqual(pausedAt + 2_000_000_000n);

      await call(server, "PUT", "/control/clock", { paused: false });
      await expect.poll(async () => (await state()).driver.started, { timeout: 10_000 }).toBeGreaterThan(frozen.started);
    } finally {
      stop.abort();
      await running;
      await server.close();
    }
  }, 60_000);
});
