/**
 * The demo's control API: JSON over HTTP on its own loopback port (`--control-port`), apart from the
 * logs server, which stands in for the tenant and has no extra endpoints. A presenter's panel
 * polls `GET /control/state` (about once a second is plenty) and uses the `PUT` routes; there is
 * no event stream. See the README's "Demo driver" section for the routes and bodies.
 *
 * The server binds 127.0.0.1 only, refuses a request whose `Host` is not a loopback name (a
 * DNS-rebound page) or whose `Origin` is not a loopback origin, and answers CORS preflights for
 * loopback origins, so a page served from another localhost port can call it. There is no
 * authentication: anything on this machine can drive the demo.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { changeClockFile, type Clock, type FileClock } from "../logs/clock.ts";
import { formatRfc3339Ns } from "../logs/time.ts";
import type { Driver } from "./driver.ts";
import { DeployError } from "./projects.ts";

const MINUTE_NS = 60_000_000_000n;
/** How much virtual time the records-per-minute figure averages over. */
const RATE_WINDOW_NS = 5n * MINUTE_NS;

export type ControlOptions = {
  readonly driver: Driver;
  readonly clock: Clock | FileClock;
  /** 0 picks a free port. */
  readonly port: number;
};

export type ControlServer = { readonly url: string; readonly port: number; close(): Promise<void> };

const isFileClock = (c: Clock | FileClock): c is FileClock => "refresh" in c;

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;
const hostOf = (hostHeader: string): string => hostHeader.replace(/:\d+$/, "").toLowerCase();

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function startControlServer(options: ControlOptions): Promise<ControlServer> {
  const { driver, clock } = options;
  // The rate to resume at: the last nonzero one this process saw.
  let lastRate = isFileClock(clock) && clock.spec().rate > 0 ? clock.spec().rate : 1;
  const samples: { v: bigint; total: number }[] = [];
  const sample = (): void => {
    const v = clock.nowNs();
    samples.push({ v, total: driver.recordCount });
    while (samples.length > 2 && (samples[0] as { v: bigint }).v < v - RATE_WINDOW_NS) samples.shift();
  };
  sample();
  const sampler = setInterval(sample, 1000);
  sampler.unref();

  const clockView = (): Record<string, unknown> => {
    const rate = isFileClock(clock) ? clock.spec().rate : 1;
    return { virtualNow: formatRfc3339Ns(clock.nowNs()), rate, paused: rate === 0, file: isFileClock(clock) ? clock.path : null };
  };

  const recordsPerMinute = (): number => {
    sample();
    const first = samples[0];
    const last = samples[samples.length - 1];
    if (first === undefined || last === undefined || last.v <= first.v) return 0;
    return Math.round(((last.total - first.total) / (Number(last.v - first.v) / 6e10)) * 10) / 10;
  };

  const state = (): Record<string, unknown> => {
    const now = clock.nowNs();
    const report = driver.report();
    const projects: Record<string, unknown> = {};
    for (const p of driver.deployments?.view() ?? []) {
      projects[p.name] = {
        label: p.label,
        ...(p.description === undefined ? {} : { description: p.description }),
        states: p.states,
        current: p.current,
        changedAt: p.changedAt === undefined ? null : formatRfc3339Ns(p.changedAt),
        deploy: p.deploy,
        deploying: p.deploying === undefined ? null : { to: p.deploying.to, stage: p.deploying.stage, since: formatRfc3339Ns(p.deploying.since) },
      };
    }
    const issues: Record<string, unknown> = {};
    for (const i of driver.issueView(now)) {
      issues[i.name] = {
        label: i.label,
        ...(i.description === undefined ? {} : { description: i.description }),
        kind: i.kind,
        on: i.on,
        ...(i.rate === undefined ? {} : { rate: i.rate, defaultRate: i.defaultRate }),
        ...(i.baselineRate === undefined ? {} : { baselineRate: i.baselineRate }),
        ...(i.since === undefined ? {} : { since: formatRfc3339Ns(i.since) }),
        ...(i.until === undefined ? {} : { until: formatRfc3339Ns(i.until) }),
      };
    }
    const j = report.journeys;
    return {
      clock: clockView(),
      projects,
      issues,
      driver: {
        started: j.started,
        retries: j.retries,
        retryLoginPromptMisses: j.retryLoginPromptMisses,
        finished: { succeeded: j.succeeded, failed: j.failed, abandoned: j.abandoned, brokenByEndpoint: j.brokenByEndpoint },
        errored: j.errored,
        lag: { currentSeconds: Number(driver.currentLagNs / 1_000_000n) / 1000, maxSeconds: Number(report.lag.overall.maxNs / 1_000_000n) / 1000 },
        records: report.records.total,
        recordsPerMinute: recordsPerMinute(),
      },
    };
  };

  const putClock = (body: Record<string, unknown>): unknown => {
    if (!isFileClock(clock)) throw new HttpError(409, "no clock file is in use (KIKORI_CLOCK is not set), so there is no clock to change");
    const hasRate = body["rate"] !== undefined;
    const hasPaused = body["paused"] !== undefined;
    if (hasRate === hasPaused) throw new HttpError(400, 'send exactly one of {"rate": <number >= 0>} or {"paused": true|false}');
    const current = clock.spec().rate;
    let rate: number;
    if (hasRate) {
      const r = body["rate"];
      if (typeof r !== "number" || !Number.isFinite(r) || r < 0) throw new HttpError(400, "rate must be a number, 0 or more (0 pauses)");
      rate = r;
    } else if (body["paused"] === true) {
      rate = 0;
    } else if (body["paused"] === false) {
      rate = current > 0 ? current : lastRate;
    } else {
      throw new HttpError(400, "paused must be true or false");
    }
    if (current > 0) lastRate = current;
    if (rate > 0) lastRate = rate;
    changeClockFile(clock.path, { rate });
    clock.refresh();
    return { clock: clockView() };
  };

  const putProject = (name: string, body: Record<string, unknown>): unknown => {
    if (body["state"] === undefined) throw new HttpError(400, 'send {"state": <index or id>}');
    try {
      const { from, to, changes, promotion } = driver.deploy(name, body["state"]);
      return {
        project: name,
        from,
        to,
        changed: changes.length,
        ...(promotion === undefined ? {} : { promotion: { switchesAt: formatRfc3339Ns(promotion.switchNs), endsAt: formatRfc3339Ns(promotion.endNs) } }),
      };
    } catch (error) {
      if (error instanceof DeployError) throw new HttpError(error.kind === "unknown" ? 404 : error.kind === "busy" ? 409 : 422, error.message);
      throw error;
    }
  };

  const putIssue = (name: string, body: Record<string, unknown>): unknown => {
    const issues = driver.issues;
    const spec = issues?.def(name)?.spec;
    if (spec === undefined) throw new HttpError(404, `no issue named ${JSON.stringify(name)}`);
    if (typeof body["on"] !== "boolean") throw new HttpError(400, 'send {"on": true|false, "forMinutes": <virtual minutes>?, "rate": <number 0 to 1>?}');
    const rate = body["rate"];
    if (rate !== undefined) {
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) throw new HttpError(400, "rate must be a number from 0 to 1");
      if (!body["on"]) throw new HttpError(400, "rate only goes with on: true");
      if (spec.kind !== "http" || spec.rate === undefined) throw new HttpError(400, "this issue does not support a rate");
    }
    let forNs: bigint | undefined;
    if (body["forMinutes"] !== undefined) {
      const m = body["forMinutes"];
      if (typeof m !== "number" || !Number.isFinite(m) || m <= 0) throw new HttpError(400, "forMinutes must be a positive number of virtual minutes");
      if (body["on"] === false) throw new HttpError(400, "forMinutes only goes with on: true");
      forNs = BigInt(Math.round(m * 60_000)) * 1_000_000n;
    }
    driver.setIssue(name, body["on"], forNs, rate);
    return { issue: (state()["issues"] as Record<string, unknown>)[name] };
  };

  const route = async (req: IncomingMessage): Promise<unknown> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter((x) => x !== "").map(decodeURIComponent);
    if (parts[0] !== "control") throw new HttpError(404, "not found");
    const method = req.method ?? "GET";
    const known =
      (parts.length === 2 && (parts[1] === "state" || parts[1] === "clock")) || (parts.length === 3 && (parts[1] === "projects" || parts[1] === "issues"));
    if (!known) throw new HttpError(404, `no ${method} ${url.pathname}`);
    if (parts[1] === "state") {
      if (method !== "GET") throw new HttpError(405, "GET only");
      return state();
    }
    if (method !== "PUT") throw new HttpError(405, "PUT only");
    const body = await readBody(req);
    if (parts[1] === "clock") return putClock(body);
    if (parts[1] === "projects") return putProject(parts[2] as string, body);
    return putIssue(parts[2] as string, body);
  };

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, value: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
      res.end(JSON.stringify(value));
    };
    const origin = req.headers.origin;
    let cors: Record<string, string> = {};
    try {
      if (!LOOPBACK.test(hostOf(req.headers.host ?? ""))) throw new HttpError(403, "the control API answers loopback host names only");
      if (origin !== undefined) {
        let ok = false;
        try {
          ok = LOOPBACK.test(new URL(origin).host.replace(/:\d+$/, "").toLowerCase());
        } catch {
          // a malformed origin is not loopback
        }
        if (!ok) throw new HttpError(403, "the control API answers loopback origins only");
        cors = { "access-control-allow-origin": origin, vary: "Origin" };
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, PUT, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });
        res.end();
        return;
      }
      send(200, await route(req), cors);
    } catch (error) {
      if (error instanceof HttpError) send(error.status, { error: error.message }, cors);
      else send(500, { error: error instanceof Error ? error.message : String(error) }, cors);
    }
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(sampler);
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 65_536) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let value: unknown;
  try {
    value = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new HttpError(400, "the body is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "the body must be a JSON object");
  return value as Record<string, unknown>;
}
