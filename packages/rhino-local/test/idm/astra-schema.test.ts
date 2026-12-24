import { afterAll, beforeAll, expect, it } from "vitest";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import type { PropertyConfig } from "../../src/idm/types.ts";
import { RhinoRunner } from "../../src/runner.ts";
let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });
const cases: Array<[string, PropertyConfig]> = [
  ["type", { type: "unmeasured-shape" }],
  ["encryption", { encryption: { cipher: "AES/CBC/PKCS5Padding", key: "example" } }],
  ["secureHash", { secureHash: { algorithm: "SHA-256" } }],
  ["customRuntimeOption", { customRuntimeOption: true }],
];
it.each(cases)("Astra #3 refuses reached %s schema instead of storing plausible values", async (flag, declaration) => {
  expectEmulationFailure(`property behavior ${flag}: widget/secret`);
  const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: "widget", schema: { properties: { secret: { type: "string", ...declaration } } } }] } }), runner);
  const result = await runner.eval({ engine: "idm", source: "try { openidm.create('managed/widget','a',{secret:'clear'}); } catch(e) {} 42;" }, { onCall: emu.onCall });
  expect(result.outcome).not.toBe("ok");
  expect(result.emulation?.missing).toContain(`property behavior ${flag}: widget/secret`);
});
it.each(["encryption", "secureHash"])("Astra #3 detects nested array item %s", async (flag) => {
  expectEmulationFailure(`property behavior ${flag}: widget/box[]/secret`);
  const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: "widget", schema: { properties: {
    box: { type: "array", items: { type: "object", properties: { secret: { type: "string", [flag]: {} } } } },
  } } }] } }), runner);
  const result = await runner.eval({ engine: "idm", source: "try { openidm.create('managed/widget','a',{box:[{secret:'clear'}]}); } catch(e) {} 42;" }, { onCall: emu.onCall });
  expect(result.outcome).not.toBe("ok");
});
it("Astra #3 alpha_user internal read/query expose encoded password while HTTP omits it", async () => {
  const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: "alpha_user", schema: { properties: { password: { type: "string" }, mail: { type: "string" } } } }] } }), runner);
  const result = await runner.eval({ engine: "idm", source: `
    var r=openidm.create('managed/alpha_user',null,{password:'secret',mail:'Mixed@Example.com'});
    var read=openidm.read('managed/alpha_user/'+r._id);
    var row=openidm.query('managed/alpha_user',{_queryFilter:'true'}).result[0];
    ({readHas:'password' in read,queryHas:'password' in row,mail:read.mail,password:read.password});
  ` }, { onCall: emu.onCall });
  expect(result).toMatchObject({ outcome: "ok", value: { readHas: true, queryHas: true, mail: "Mixed@Example.com", password: expect.stringMatching(/^\{PBKDF2-HMAC-SHA256\}/) } });
});
