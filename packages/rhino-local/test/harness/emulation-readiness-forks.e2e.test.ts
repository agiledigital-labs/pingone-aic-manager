import { expect, it } from "vitest";
import { readinessCases } from "./emulation-readiness-cases.ts";
import { CHILD_TEST_MS, runChild } from "./emulation-child.ts";

const native = ["--configLoader", "native", "--no-cache"];

it("R6 #2 missing collection super hook gets a bounded readiness error", async () => {
  const result = await runChild("tenant", "forks", true, { R6_BROKEN_RUNNER: "true" }, native);
  expect(result.code, result.output + result.report).toBe(1);
  expect(result.output + result.report).toContain("Emulation runner collection readiness timed out after 500ms");
}, CHILD_TEST_MS);

readinessCases("forks");
