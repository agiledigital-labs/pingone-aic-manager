import { relative } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, inject } from "vitest";
import { JVM_POOL_CONTEXT } from "../pool.ts";
import type { z } from "zod";
import type {
  RunnerTestFile as File,
  RunnerTestSuite as VitestSuite,
} from "vitest";
// The tenant lane's heavy modules load only when a suite opts into it: a
// local-only run (every run without AIC_SCRIPT_TESTER_AIC) never pays for
// them, which matters most under Vitest's default per-file isolation.
import type { AicFileLease } from "../aic/file-lease.ts";
import type { chainFromRunResult as ChainFromRunResult } from "../aic/conform.ts";
import { createLeaseIdentity } from "../aic/lease-identity.ts";
import type { AicIo } from "../aic/tenant.ts";
import type { TenantProvider } from "../aic/provider.ts";
import { clearAicTrace, takeAicTrace } from "../aic/trace.ts";
import { projectRoot } from "../project.ts";
import { DEFAULT_SPAWN_TIMEOUT_MS, RhinoRunner } from "../runner.ts";
import { setTimingFile } from "../timing.ts";
import { recordFailureIfAny } from "./failures.ts";
import {
  Lease,
  type LeaseLane,
  type LeaseOptions,
  type Suite,
} from "./lease.ts";

import { useEmulationGuard } from "./emulation-guard.ts";
export { expectEmulationFailure, expectHarnessFault, useEmulationGuard } from "./emulation-guard.ts";
export type { EmulationGuardSource } from "./emulation-guard.ts";

export interface UseLeaseAicOptions {
  id: string;
  realm?: string;
  tenant?: string;
  project?: string;
  /** Where the tenant and its bearer come from; see `resolveTenantProvider`. */
  provider?: TenantProvider;
  unsupported?: "fail" | "skip";
}

export interface UseLeaseOptions
  extends Partial<Omit<LeaseOptions, "runner" | "lane" | "realm" | "scriptName" | "loggerScriptId" | "oneShotRunId">> {
  spawnTimeoutMs?: number;
  aic?: UseLeaseAicOptions;
  /** Preserved by `aicWhenEnabled()` when the tenant lane is off. */
  aicIntent?: true;
  /** Injected fake seam for adapter tests; production uses the default AIC I/O. */
  aicIo?: AicIo;
  /** Injected filesystem seam for adapter tests. */
  aicStateDir?: string;
}

/** The env var that opts a run into the tenant lane. */
export const AIC_LANE_ENV = "AIC_SCRIPT_TESTER_AIC";

/**
 * Spread into `useLease` options to run both lanes when `AIC_SCRIPT_TESTER_AIC=1`.
 *
 * Off by default, deliberately. The tenant lane needs an unlocked agent and
 * network, which CI has neither of, and a checkout without them should still
 * be able to run the whole suite offline — so opting in is a per-invocation
 * decision, not a property of the file:
 *
 *     npm test                      # local lane only, as before
 *     AIC_SCRIPT_TESTER_AIC=1 npm test    # both lanes, against the sandbox
 *
 * `id` must be unique per file: it seeds the deterministic resource ids, and
 * one AIC lease per file is enforced. The returned intent marker remains when
 * disabled so suite validation is the same with and without the env var.
 */
export function aicWhenEnabled(
  id: string,
  realm = "alpha"
): { aicIntent: true; aic?: UseLeaseAicOptions } {
  return {
    aicIntent: true,
    ...(process.env[AIC_LANE_ENV] === "1" ? { aic: { id, realm } } : {}),
  };
}

const aicLeaseByFile = new Map<string, string>();

/** Lets the readiness error and JVM cleanup reach Vitest before its hook times out. */
const STARTUP_GRACE_MS = 3_000;

/**
 * Borrow this worker slot's warm JVM from the reporter's pool when there is
 * one (src/pool.ts); otherwise start a JVM. With no worker slot id a pooled JVM
 * could never be found again, and would sit idle until the run ended, so spawn
 * and close instead.
 */
function openRunner(spawnTimeoutMs: number, shared: boolean): Promise<RhinoRunner> {
  const pool = inject(JVM_POOL_CONTEXT);
  return pool === undefined || process.env.VITEST_POOL_ID === undefined
    ? RhinoRunner.spawn({ spawnTimeoutMs })
    : RhinoRunner.borrow(pool, { shared, spawnTimeoutMs });
}

/**
 * A runner for the tests of one `describe` or file, for the journey and IDM
 * emulators: borrowed from the pool, as `useLease` does, and closed after them.
 * Call it at describe scope and read `runner` inside a test or a later hook.
 *
 * The borrow is exclusive, because IDM scripts (managed hooks, endpoints) run
 * with no class shutter. A JVM that ran one is not lent again; one that ran only
 * journey scripts goes back to the pool warm.
 */
export function useRunner(options: { spawnTimeoutMs?: number } = {}): { readonly runner: RhinoRunner } {
  const spawnTimeoutMs = options.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  let runner: RhinoRunner | undefined;
  // eslint-disable-next-line no-empty-pattern
  beforeAll(async ({}, scope) => {
    setTimingFile(vitestFilePath(scope));
    runner = await openRunner(spawnTimeoutMs, false);
  }, spawnTimeoutMs + STARTUP_GRACE_MS);
  useEmulationGuard(() => runner);
  afterAll(async () => {
    await runner?.close();
    runner = undefined;
  }, 30_000);
  return {
    get runner(): RhinoRunner {
      if (runner === undefined)
        throw new Error("rhino-local: runner used outside its tests — call useRunner() at describe scope, and read .runner inside a test or a hook after it");
      return runner;
    },
  };
}

/**
 * Take a lease for one test file, and register its own lifecycle.
 *
 * The hooks are registered here rather than left to the author because
 * forgetting teardown is the one mistake that leaks tenant state, and it
 * leaks silently — the suite still passes. Owning the hooks makes the leak
 * impossible to cause by omission. The same applies to failure records: the
 * author must not have to remember to write the transaction id down.
 */
export function useLease<TSchema extends z.ZodType>(
  suite: Suite<TSchema>,
  options: UseLeaseOptions = {}
): Lease<TSchema> {
  if ((options.aic !== undefined || options.aicIntent === true) && suite.spec.scriptName !== undefined) {
    throw new Error(
      `rhino-local: suite ${JSON.stringify(suite.spec.name)} sets scriptName, but AIC uploads the subject under a generated name; remove scriptName for AIC conformance`
    );
  }
  if ((options.aic !== undefined || options.aicIntent === true) && suite.spec.always?.cookieName !== undefined) {
    throw new Error("rhino-local: cookieName is fixed by the tenant when aicWhenEnabled is used; remove the explicit cookieName");
  }
  const uploadedIdentity = options.aic === undefined ? undefined :
    createLeaseIdentity({ id: options.aic.id, source: suite.spec.script, outcomes: suite.spec.outcomes });
  const uploadedName = uploadedIdentity === undefined ? undefined : `${uploadedIdentity.treeName}-subject`;
  let runner: RhinoRunner | undefined;
  let aicLease: AicFileLease | undefined;
  let chainFromRunResult: typeof ChainFromRunResult | undefined;
  let tenantCookieName: string | undefined;
  const lane: LeaseLane | undefined =
    options.aic === undefined
      ? undefined
      : {
          run: ({ result, source, hooks }) => {
            if (aicLease === undefined || chainFromRunResult === undefined) {
              throw new Error("rhino-local: AIC lease used before beforeAll completed");
            }
            return aicLease.run({ ...chainFromRunResult(result), source, hooks });
          },
          endTest: () =>
            aicLease?.endTest() ?? Promise.resolve(),
        };
  const lease = new Lease(suite.spec, {
    get runner(): RhinoRunner {
      if (runner === undefined) {
        throw new Error(
          "rhino-local: lease used before beforeAll ran — call useLease() at describe scope, not inside a test"
        );
      }
      return runner;
    },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.allowResidue !== undefined ? { allowResidue: options.allowResidue } : {}),
    ...(lane === undefined ? {} : { lane }),
    ...(options.aic === undefined ? {} : { realm: options.aic.realm ?? "alpha" }),
    aicIntent: options.aic !== undefined || options.aicIntent === true,
    get cookieName(): string | undefined { return tenantCookieName; },
    ...(uploadedName === undefined ? {} : { scriptName: uploadedName }),
    ...(uploadedIdentity === undefined ? {} : { loggerScriptId: uploadedIdentity.ids.subjectScript }),
    testName: () => expect.getState().currentTestName ?? suite.spec.name,
  } as LeaseOptions);

  const spawnTimeoutMs = options.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  const startupHookTimeoutMs = spawnTimeoutMs + STARTUP_GRACE_MS;
  // Vitest 5 requires fixture destructuring before the suite argument.
  // eslint-disable-next-line no-empty-pattern
  beforeAll(async ({}, scope) => {
    setTimingFile(vitestFilePath(scope));
    runner = await openRunner(spawnTimeoutMs, true);
    lease.open();
    if (options.aic !== undefined) {
      claimAicLeaseForFile(vitestFilePath(scope), options.aic.id);
      const [{ AicFileLease }, conform] = await Promise.all([
        import("../aic/file-lease.ts"),
        import("../aic/conform.ts"),
      ]);
      chainFromRunResult = conform.chainFromRunResult;
      aicLease = new AicFileLease({
        id: options.aic.id,
        suiteName: suite.spec.name,
        source: suite.spec.script,
        outcomes: suite.spec.outcomes,
        ...(suite.spec.libraries === undefined ? {} : { libraries: suite.spec.libraries }),
        ...(options.aic.realm === undefined ? {} : { realm: options.aic.realm }),
        ...(options.aic.tenant === undefined ? {} : { tenant: options.aic.tenant }),
        ...(options.aic.project === undefined ? {} : { project: options.aic.project }),
        ...(options.aic.provider === undefined ? {} : { provider: options.aic.provider }),
        ...(options.aic.unsupported === undefined
          ? {}
          : { unsupported: options.aic.unsupported }),
        ...(options.aicIo === undefined ? {} : { io: options.aicIo }),
        ...(options.aicStateDir === undefined
          ? {}
          : { stateDir: options.aicStateDir }),
      });
      await aicLease.open();
      tenantCookieName = await aicLease.cookieName();
    }
  }, startupHookTimeoutMs);

  beforeEach((context) => {
    clearAicTrace();
    context.onTestFailed(async () => {
      const trace = takeAicTrace();
      try {
        await recordFailureIfAny({
          trace,
          testName: expect.getState().currentTestName ?? context.task.name,
          file: relative(projectRoot(), context.task.file.filepath),
          suite: suite.spec.name,
          timestamp: new Date().toISOString(),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.emitWarning(`rhino-local: could not record failure for show-log: ${message}`);
      }
    });
  });

  // Register before teardown: Vitest's default stack order checks after cleanup.
  useEmulationGuard(() => runner);

  afterEach(async () => {
    await lease.endTest();
  });

  afterAll(async () => {
    const errors: unknown[] = [];
    try {
      await aicLease?.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      await lease.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      await runner?.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "rhino-local lease teardown failed");
    }
  }, 30_000);

  return lease;
}

export function claimAicLeaseForFile(file: string, id: string): void {
  const existing = aicLeaseByFile.get(file);
  if (existing !== undefined) {
    throw new Error(
      `rhino-local: test file already has AIC lease ${JSON.stringify(existing)}; split ${JSON.stringify(id)} into another file`
    );
  }
  aicLeaseByFile.set(file, id);
}

export function releaseAicLeaseForFile(file: string, id?: string): void {
  if (id === undefined || aicLeaseByFile.get(file) === id) {
    aicLeaseByFile.delete(file);
  }
}

function vitestFilePath(scope: Readonly<VitestSuite | File>): string {
  return "filepath" in scope ? scope.filepath : scope.file.filepath;
}
