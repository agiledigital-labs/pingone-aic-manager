/** The regexpMatches policy (docs/api/10, measured 2026-12-27). The schema is invented. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { expectHarnessFault } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator, type ManagedType } from "../../src/idm/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); }, 30_000);

const rx = (...params: Record<string, JsonValue>[]) =>
  ({ type: "string", policies: params.map((entry) => ({ policyId: "regexpMatches", params: entry })) });
const type: ManagedType = { name: "widget", schema: { required: [], properties: {
  code: rx({ regexp: "^[0-9]{3}$" }), any: rx({ regexp: "b+" }), fold: rx({ regexp: "^ab+$", flags: "i" }), empty: rx({ regexp: "^x*$", flags: "" }),
  nil: rx({ regexp: "b", flags: null }), both: rx({ regexp: "^a" }, { regexp: "z$" }), sticky: rx({ regexp: "b", flags: "y" }),
} } };
const create = (body: Record<string, JsonValue>) =>
  new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type] } }), runner)
    .request({ method: "POST", path: "managed/widget", query: { _action: "create" }, body });
const failed = (property: string, regexp: string, flags: string | null, params: JsonValue) =>
  ({ property, policyRequirements: [{ regexp, flags, params, policyRequirement: "MATCH_REGEXP" }] });

it.each([{ code: "123" }, { code: "" }, { code: null }, { any: "abbc" }, { fold: "ABB" }])("accepts %j", async (body) => {
  expect((await create(body)).status).toBe(201);
});
it.each([
  [{ code: "12" }, [failed("code", "^[0-9]{3}$", null, { regexp: "^[0-9]{3}$" })]],
  [{ code: "123\n" }, [failed("code", "^[0-9]{3}$", null, { regexp: "^[0-9]{3}$" })]],
  [{ any: "x" }, [failed("any", "b&#43;", null, { regexp: "b&#43;" })]],
  [{ fold: "q" }, [failed("fold", "^ab&#43;$", "i", { regexp: "^ab&#43;$", flags: "i" })]],
  [{ empty: "y" }, [failed("empty", "^x*$", "", { regexp: "^x*$", flags: "" })]],
  [{ nil: "x" }, [failed("nil", "b", null, { regexp: "b", flags: null })]],
  [{ both: "q" }, [failed("both", "^a", null, { regexp: "^a" }), failed("both", "z$", null, { regexp: "z$" })]],
])("refuses %j with one MATCH_REGEXP per policy", async (body, requirements) => {
  const result = await create(body);
  expect(result.status).toBe(403);
  expect((result.body as { detail: { failedPolicyRequirements: unknown } }).detail.failedPolicyRequirements).toEqual(requirements);
});
it("faults on flags no probe covered", async () => {
  expectHarnessFault("idm-policy/unmeasured");
  expect((await create({ sticky: "b" })).status).toBe(501);
});
