/** `useRunner()` across real Vitest files, and the timing rows that say which file cost which JVM. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useRunner } from "../../src/harness/index.ts";
import { summarizeTiming } from "../../src/timing.ts";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "rhino-use-runner-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function run(extra: Record<string, string> = {}): Promise<string> {
  const timing = join(dir, "timing.jsonl");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && !key.startsWith("VITE_")));
  delete env.AIC_SCRIPT_TESTER_JVM_POOL;
  const vitest = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
  const [code, output] = await new Promise<[number | string | null | undefined, string]>((resolve) => {
    execFile(process.execPath, [vitest, "run", "--config", "test/fixtures/use-runner/config.ts"], {
      timeout: 60_000,
      env: { ...env, AIC_SCRIPT_TESTER_JVM: "host", NO_COLOR: "1", AIC_SCRIPT_TESTER_TIMING: timing, ...extra },
    }, (error, stdout, stderr) => resolve([error === null ? 0 : error.code, stdout + stderr]));
  });
  expect(code, output).toBe(0);
  return readFile(timing, "utf8");
}
const at = (name: string): string => expect.stringMatching(new RegExp(`test/fixtures/use-runner/${name}\\.fixture\\.ts$`)) as string;

describe("useRunner", () => {
  it("lends one JVM to journey files, and names the file whose hook cost it", async () => {
    const text = await run();
    const rows = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const of = (type: string) => rows.filter((row) => row.type === type);
    expect(of("spawn")).toMatchObject([{ pooled: true, file: at("a-journey") }, { pooled: true, file: at("c-journey") }]);
    expect(of("borrow").map((row) => row.file)).toEqual([at("a-journey"), at("b-hook"), at("c-journey")]);
    expect(of("borrow").map((row) => row.jvmId === of("spawn")[0]!.jvmId)).toEqual([true, true, false]);
    // On a busy machine the pool can stop before the last file's JVM is back, which then discards that one too.
    expect(of("pool-discard").filter((row) => row.reason !== "JVM pool stopped")).toMatchObject([{ jvmId: of("spawn")[0]!.jvmId, reason: "JVM ran unshuttered work", file: at("b-hook") }]);
    expect(of("job").map((row) => row.file)).toEqual([at("a-journey"), at("b-hook"), at("b-hook"), at("c-journey")]);
    // A reused worker's first publish of a file comes before the setup file names it; each file still opens with its own.
    const order = of("publish").map((row) => row.file).filter((file, index, all) => file !== all[index - 1]);
    expect(order).toEqual([at("a-journey"), at("b-hook"), at("c-journey")]);
    // The first and last fixtures are the same file but for the name, so one that also counted the next file's first publish would have more.
    const [first, , last] = ["a-journey", "b-hook", "c-journey"].map((name) => of("publish").filter((row) => String(row.file).includes(name)).length);
    expect(first).toBe(last);
    expect(rows.every((row) => typeof row.file === "string")).toBe(true);
    expect(summarizeTiming(text)).toMatchObject({ spawns: 2, unpooledSpawns: 0, borrows: 3, discards: expect.arrayContaining([{ reason: "JVM ran unshuttered work", jvms: 1 }]) as unknown });
  }, 90_000);

  it("starts a JVM per file with the pool off", async () => {
    expect(summarizeTiming(await run({ AIC_SCRIPT_TESTER_JVM_POOL: "0" }))).toMatchObject({
      spawns: 3, unpooledSpawns: 3, borrows: 0, discards: [],
      files: ["a-journey", "b-hook", "c-journey"].map((name) => ({ file: at(name), spawns: 1, unpooledSpawns: 1, discards: 0 })),
    });
  }, 90_000);

  describe("outside its tests", () => {
    const jvm = useRunner();
    let early: unknown;
    try { void jvm.runner; } catch (error) { early = error; }
    it("says where to read the runner", () => {
      expect(String(early)).toMatch(/read \.runner inside a test/);
      expect(jvm.runner).toBeDefined();
    });
  });
});
