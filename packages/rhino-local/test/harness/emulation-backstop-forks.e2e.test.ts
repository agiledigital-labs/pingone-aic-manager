import { expect, it } from "vitest";
import { backstopCases } from "./emulation-backstop-cases.ts";
import { runChild } from "./emulation-child.ts";

it("R5 setup refuses missing run enforcement", async () => {
  const result = await runChild("tenant", "forks", true, { R5_NO_RUNNER: "true" });
  expect(result.code, result.output + result.report).toBe(1);
  expect(result.output + result.report).toContain("requires the vitest-runner");
}, 30_000);

backstopCases("forks");
