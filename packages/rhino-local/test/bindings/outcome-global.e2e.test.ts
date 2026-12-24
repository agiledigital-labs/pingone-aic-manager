import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCase } from "../../src/bindings/index.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { decideFromState } from "../../cases/index.ts";

// The same rule as outcome.test.ts, in Rhino itself: its global object and its top-level const are
// not node's.
describe("the global outcome in Rhino", () => {
  let runner: RhinoRunner;
  beforeAll(async () => {
    runner = await RhinoRunner.spawn();
  }, 60_000);
  afterAll(async () => {
    await runner?.close();
  }, 30_000);

  it.each([
    ['outcome = "false";', "false"],
    ['var outcome = "false";', "false"],
    ['this.outcome = "false";', "false"],
    ['outcome = "fal" + "se";', "false"],
    ['const outcome = "false";', null],
    ["outcome = false;", null],
    ['outcome = "";', null],
    ["1;", null],
  ])("%s", async (script, expected) => {
    const { effects } = await runCase(runner, { ...decideFromState, script }, { timeoutMs: 5_000 });
    expect(effects.outcome).toBe(expected);
  });
});
