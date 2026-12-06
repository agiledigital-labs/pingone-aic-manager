#!/usr/bin/env node
/**
 * Serve the emulated monitoring-logs API and drive demo traffic into it.
 *
 *   aic-emulator-demo --journeys journeys.json --mix mix.json [--breaks breaks.json]
 *                     [--projects projects.json] [--issues issues.json] [--control-port N]
 *                     [--port N] [--host H] [--seed S] [--scale X] [--concurrency N]
 *                     [--retention-days N] [--requests-per-minute N|off]
 *
 * Keys: API_KEY_ID and API_KEY_SECRET. Clock: KIKORI_CLOCK (a live virtual-clock
 * file), else real time. See the README's "Demo driver" section for the file
 * formats. Runs until SIGINT or SIGTERM, then prints the run's report and exits 1 if any
 * journey the engine answered 400 or 501 (behaviour the emulator does not model), else 0.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { IdmConfig, IdmEmulator } from "../src/idm/index.ts";
import { JourneyEmulator } from "../src/journey/engine.ts";
import { clockFromEnv } from "../src/logs/clock.ts";
import { startControlServer } from "../src/demo/control.ts";
import { Issues, parseIssues } from "../src/demo/issues.ts";
import { Deployments, parseProjects } from "../src/demo/projects.ts";
import { startLogsServer } from "../src/logs/server.ts";
import { LogStore } from "../src/logs/store.ts";
import { formatRfc3339Ns } from "../src/logs/time.ts";
import { parseBreaks } from "../src/demo/breaks.ts";
import { clockPacer, Driver } from "../src/demo/driver.ts";
import { loadJourneys } from "../src/demo/load.ts";
import { exitCode, finalReport, statusLine } from "../src/demo/summary.ts";
import { parseMix } from "../src/demo/mix.ts";
import { RhinoRunner } from "../src/runner.ts";

try {
  const { values } = parseArgs({
    options: {
      journeys: { type: "string" },
      mix: { type: "string" },
      breaks: { type: "string" },
      projects: { type: "string" },
      issues: { type: "string" },
      "control-port": { type: "string" },
      port: { type: "string", default: "8080" },
      host: { type: "string", default: "127.0.0.1" },
      seed: { type: "string", default: "demo" },
      scale: { type: "string", default: "1" },
      concurrency: { type: "string", default: "8" },
      "retention-days": { type: "string", default: "30" },
      "requests-per-minute": { type: "string", default: "60" },
    },
  });
  const id = process.env["API_KEY_ID"];
  const secret = process.env["API_KEY_SECRET"];
  if (!id || !secret) throw new Error("set API_KEY_ID and API_KEY_SECRET");
  if (values.journeys === undefined || values.mix === undefined) throw new Error("--journeys and --mix are required");
  const rpmText = values["requests-per-minute"];
  const rpm = rpmText === "off" ? false : Number(rpmText);
  if (rpm !== false && (!Number.isInteger(rpm) || rpm < 1)) throw new Error("--requests-per-minute must be a positive integer or off");
  const days = Number(values["retention-days"]);
  if (!Number.isInteger(days) || days < 1) throw new Error("--retention-days must be a positive integer");
  const scale = Number(values.scale);
  const concurrency = Number(values.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer");
  const port = Number(values.port);

  const controlPort = values["control-port"] === undefined ? undefined : Number(values["control-port"]);
  if (controlPort !== undefined && (!Number.isInteger(controlPort) || controlPort < 0 || controlPort > 65535)) throw new Error("--control-port must be a port number");
  if (controlPort === undefined && (values.projects !== undefined || values.issues !== undefined))
    console.error("note: --projects and --issues are only reachable through the control API; set --control-port to use them");
  const mixRaw: unknown = JSON.parse(readFileSync(values.mix, "utf8"));
  const baseMix = parseMix(mixRaw);
  const breaks = values.breaks === undefined ? [] : parseBreaks(readFileSync(values.breaks, "utf8"));
  const { config, idm, engine } = loadJourneys(values.journeys);
  const deployments =
    values.projects === undefined ? undefined : new Deployments({ config, engine, mix: mixRaw }, parseProjectsFile(values.projects));
  const issues = values.issues === undefined ? undefined : new Issues(parseIssuesFile(values.issues));
  const mix = deployments?.current().mix ?? baseMix;
  issues?.baselines(mix);
  const clock = clockFromEnv();
  const store = new LogStore({ clock, retentionNs: BigInt(days) * 24n * 3600n * 1_000_000_000n });
  const server = await startLogsServer({ store, clock, keys: { id, secret }, port, host: values.host, requestsPerMinute: rpm });
  const runner = await RhinoRunner.spawn();
  const idmEmulator = new IdmEmulator(new IdmConfig(idm), runner);
  const driver = new Driver({
    mix,
    config,
    makeEngine: (options, live) => new JourneyEmulator(live, runner, idmEmulator, options),
    engine,
    idm: idmEmulator,
    sink: store,
    pacer: clockPacer(clock),
    seed: values.seed,
    breaks,
    ...(issues === undefined ? {} : { issues }),
    ...(deployments === undefined ? {} : { deployments }),
    scale,
    concurrency,
    onBehind: ({ lagNs, tag }) => console.error(`behind the clock by ${Number(lagNs / 1_000_000n) / 1000} virtual s on ${tag}`),
    onError: (error, tag) => console.error(`${tag}: ${error instanceof Error ? error.message : String(error)}`),
  });
  const control = controlPort === undefined ? undefined : await startControlServer({ driver, clock, port: controlPort });
  if (control !== undefined) console.error(`control API on ${control.url}/control/state`);
  const stop = new AbortController();
  const started = clock.nowNs();
  console.error(`aic-emulator-demo listening on ${server.url}; traffic from ${formatRfc3339Ns(started)} (virtual)`);
  const status = setInterval(() => {
    console.error(statusLine(driver.report(), clock.nowNs()));
  }, 30_000);
  const shutdown = (): void => stop.abort();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  const report = await driver.run({ signal: stop.signal });
  clearInterval(status);
  await control?.close();
  await server.close();
  await runner.close();
  console.error(finalReport(report));
  // A 400 or 501 from the engine means the demo did not run what it claims; say so in the status.
  process.exit(exitCode(report));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

function parseProjectsFile(path: string): ReturnType<typeof parseProjects> {
  try {
    return parseProjects(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function parseIssuesFile(path: string): ReturnType<typeof parseIssues> {
  try {
    return parseIssues(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
