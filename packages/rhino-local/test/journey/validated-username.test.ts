/** `ValidatedUsernameNode` with `validateInput: true` (docs/api/25-journey-runtime.md, "Validated Username", 2026-12-24). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, type JourneyOptions } from "../../src/journey/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });

const S = { type: "string" };
/** alpha_user's own declarations for these properties, but for `coded`, `untitled` and `defaulted`. */
const PROPERTIES = {
  userName: { ...S, title: "Username", minLength: 1, policies: [
    { policyId: "valid-username" },
    { params: { forbiddenChars: ["/"] }, policyId: "cannot-contain-characters" },
    { params: { minLength: 1 }, policyId: "minimum-length" },
    { params: { maxLength: 255 }, policyId: "maximum-length" },
  ] },
  mail: { ...S, title: "Email Address", policies: [{ policyId: "valid-email-address-format" }, { params: {}, policyId: "not-empty" }] },
  frIndexedString1: { ...S, title: "Generic Indexed String 1" },
  coded: { ...S, title: "Code", pattern: "^a" },
  untitled: S,
  cond: { ...S, title: "Conditional", conditionalPolicies: [] },
  odd: { ...S, title: "Odd", policies: [{ policyId: "own-rule" }] },
  short: { ...S, title: "Short", policies: [{ policyId: "minimum-length", params: {} }] },
  chars: { ...S, title: "Chars", policies: [{ policyId: "cannot-contain-characters", params: { forbiddenChars: 5 } }] },
  extra: { ...S, title: "Extra", policies: [{ policyId: "minimum-length", params: { minLength: 1, other: 1 } }] },
};
async function store(type = "alpha_user", policy = false): Promise<IdmEmulator> {
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: type, schema: { properties: PROPERTIES, required: ["userName", "mail"] } }] } }),
    runner, policy ? { policy: () => undefined } : {});
  await idm.request({ method: "PUT", path: `managed/${type}/00000000-0000-0000-0000-0000000000a1`, body: { userName: "alice ann\u00e9", mail: "a@example.com" } });
  return idm;
}

const b64 = (source: string) => ({ evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") });
const SHOW = `callbacksBuilder.hiddenValueCallback("state", JSON.stringify({ username: nodeState.get("username"), attributes: nodeState.get("objectAttributes") }));`;
type Setup = { siblings?: string[]; esv?: Record<string, string>; node?: Record<string, unknown>; page?: "PasswordCollectorNode" | "UsernameCollectorNode" | "ValidatedPasswordNode" | undefined; type?: string; seed?: string; policy?: boolean; options?: JourneyOptions };
async function journey({ siblings = [], node = {}, page, type = "alpha_user", seed = "", policy = false, options = {} }: Setup = {}): Promise<JourneyEmulator> {
  const config = new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "seed", identityResource: `managed/${type}`, nodes: {
      seed: { nodeType: "ScriptedDecisionNode", connections: { next: page ? "page" : "vu" } },
      ...(page ? { page: { nodeType: "PageNode", connections: { outcome: "show" } } } : { vu: { nodeType: "ValidatedUsernameNode", connections: { outcome: "show" } } }),
      show: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
    } } },
    nodes: {
      ScriptedDecisionNode: { seed: { script: "seed", outcomes: ["next"] }, show: { script: "show", outcomes: ["true"] } },
      ValidatedUsernameNode: { vu: { usernameAttribute: "userName", validateInput: true, ...node }, other: { usernameAttribute: "mail", validateInput: true }, plain: { usernameAttribute: "mail", validateInput: false }, byEsv: { usernameAttribute: "mail", validateInput: { $bool: "&{esv.validate}" } } },
      ...(page ? { PageNode: { page: { nodes: [...["vu", ...siblings].map((_id) => ({ _id, nodeType: "ValidatedUsernameNode" })), { _id: "pw", nodeType: page }] } }, [page]: { pw: page === "ValidatedPasswordNode" ? { passwordAttribute: "password", validateInput: true } : {} } } : {}),
    },
    scripts: { seed: b64(`${seed}action.goTo("next");`), show: b64(SHOW) },
  });
  return new JourneyEmulator(config, runner, await store(type, policy), options);
}
const post = (emu: JourneyEmulator, body: JsonValue = {}) =>
  emu.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body });
type Callback = { type: string; output: { name: string; value: JsonValue }[]; input: { name: string; value: JsonValue }[] };
const callbacks = (reply: { body: unknown }) => (reply.body as { callbacks: Callback[] }).callbacks;
const output = (callback: Callback) => Object.fromEntries(callback.output.map((one) => [one.name, one.value]));
const state = (reply: { body: unknown }) => JSON.parse(String(output(callbacks(reply)[0]!).value)) as JsonValue;
/** The callback as the probe printed it: what failed, `validateOnly`, and the two inputs. */
const brief = (reply: { body: unknown }) => {
  const [first] = callbacks(reply);
  const { failedPolicies, validateOnly } = output(first!);
  return { type: first!.type, failed: failedPolicies, validateOnly, input: first!.input };
};
const sent = (value: string, failed: string[] = [], only = false) => ({
  type: "ValidatedCreateUsernameCallback", failed, validateOnly: only,
  input: [{ name: "IDToken1", value }, { name: "IDToken1validateOnly", value: only }],
});
function fill(reply: { body: unknown }, value: JsonValue, { only = false, password }: { only?: boolean; password?: string | undefined } = {}): JsonValue {
  const body = structuredClone(reply.body) as { callbacks: Callback[] };
  body.callbacks[0]!.input[0]!.value = value;
  if (body.callbacks[0]!.input[1]) body.callbacks[0]!.input[1].value = only;
  if (password !== undefined) body.callbacks[1]!.input[0]!.value = password;
  return body as unknown as JsonValue;
}

const REQUIRED = '{ "policyRequirement": "REQUIRED" }';
const MIN = '{ "params": { "minLength": 1 }, "policyRequirement": "MIN_LENGTH" }';
const MAX = '{ "params": { "maxLength": 255 }, "policyRequirement": "MAX_LENGTH" }';
const SLASH = '{ "params": { "forbiddenChars": "/" }, "policyRequirement": "CANNOT_CONTAIN_CHARACTERS" }';
const TYPE = '{ "params": { "invalidType": "null", "validTypes": [ "string" ] }, "policyRequirement": "VALID_TYPE" }';
const TAKEN = '{ "policyRequirement": "VALID_USERNAME" }';
const EMAIL = '{ "policyRequirement": "VALID_EMAIL_ADDRESS_FORMAT" }';

const IN_PAGE = "a ValidatedPasswordNode that validates is judged in a Page as it is alone; only a short password beside a refused username was measured there";
const provenance = (reply: { provenance: readonly { kind: string; behavior: string }[] }) =>
  reply.provenance.filter((one) => one.kind === "assumed" && one.behavior === IN_PAGE).map((one) => one.behavior);

describe("validated username", () => {
  it("sends the property's policies, as AIC does for userName", async () => {
    const [callback] = callbacks(await post(await journey()));
    expect(callback!.output).toEqual([
      { name: "policies", value: {
        policyRequirements: ["REQUIRED", "MIN_LENGTH", "VALID_TYPE", "VALID_USERNAME", "CANNOT_CONTAIN_CHARACTERS", "MAX_LENGTH"],
        fallbackPolicies: null,
        name: "userName",
        policies: [
          { policyRequirements: ["REQUIRED"], policyId: "required" },
          { policyRequirements: ["REQUIRED"], policyId: "not-empty" },
          { policyRequirements: ["MIN_LENGTH"], policyId: "minimum-length", params: { minLength: 1 } },
          { policyRequirements: ["VALID_TYPE"], policyId: "valid-type", params: { types: ["string"] } },
          { policyId: "valid-username", policyRequirements: ["VALID_USERNAME"] },
          { params: { forbiddenChars: ["/"] }, policyId: "cannot-contain-characters", policyRequirements: ["CANNOT_CONTAIN_CHARACTERS"] },
          { params: { minLength: 1 }, policyId: "minimum-length", policyRequirements: ["MIN_LENGTH"] },
          { params: { maxLength: 255 }, policyId: "maximum-length", policyRequirements: ["MAX_LENGTH"] },
        ],
        conditionalPolicies: null,
      } },
      { name: "failedPolicies", value: [] },
      { name: "validateOnly", value: false },
      { name: "prompt", value: "Username" },
    ]);
  });

  it.each([
    ["an empty answer", "", [REQUIRED, MIN, MIN, MAX]],
    ["a slash", "a/b", [SLASH]],
    ["256 characters and a slash", `/${"u".repeat(255)}`, [SLASH, MAX]],
    ["a taken name", "alice ann\u00e9", [TAKEN]],
    ["a taken name in capitals", "ALICE ANN\u00c9", [TAKEN]],
    ["a taken name with other spaces", " alice \t ann\u00e9 ", [TAKEN]],
    ["a taken name decomposed", "alice anne\u0301", [TAKEN]],
    ["a blank", " ", []],
    ["255 characters", "u".repeat(255), []],
    ["a taken name without its space", "aliceann\u00e9", []],
    ["a taken name without its accent", "alice anne", []],
  ])("%s", async (_name, value, failed) => {
    const emu = await journey();
    // Only asking: sent back whatever the verdict, with nothing written.
    const asked = await post(emu, fill(await post(emu), value, { only: true }));
    expect(brief(asked)).toEqual(sent(value, failed, true));
    const answered = await post(emu, fill(await post(emu), value));
    if (failed.length) expect(brief(answered)).toEqual(sent(value, failed));
    else expect(state(answered)).toEqual({ username: value, attributes: { userName: value } });
  });

  it("goes on from a refusal or a validate-only answer, and an authId alone shows it blank", async () => {
    const emu = await journey({ seed: "nodeState.putShared('objectAttributes', { userName: 'before', mail: 'm' });" });
    const refused = await post(emu, fill(await post(emu), "a/b"));
    expect(brief(await post(emu, { authId: (refused.body as { authId: string }).authId }))).toEqual(sent(""));
    const asked = await post(emu, fill(refused, "fine", { only: true }));
    // Sent back untouched, the client's validateOnly is still true.
    expect(brief(await post(emu, asked.body as JsonValue))).toEqual(sent("fine", [], true));
    expect(state(await post(emu, fill(asked, "fine")))).toEqual({ username: "fine", attributes: { userName: "fine", mail: "m" } });
  });

  it("in a Page, comes back for its own refusal or a sibling's", async () => {
    const emu = await journey({ page: "PasswordCollectorNode" });
    const first = await post(emu);
    expect(callbacks(first).map((one) => one.type)).toEqual(["ValidatedCreateUsernameCallback", "PasswordCallback"]);
    const refused = await post(emu, fill(first, "a/b", { password: "x" }));
    expect(brief(refused)).toEqual(sent("a/b", [SLASH]));
    expect(callbacks(refused)[1]!.input).toEqual([{ name: "IDToken2", value: "" }]);
    // Discriminating: the accepted name comes back without the failure its own last sending named.
    expect(brief(await post(emu, fill(refused, "good", { password: "" })))).toEqual(sent("good"));
    expect(brief(await post(emu, fill(refused, "good", { only: true, password: "x" })))).toEqual(sent("good", [], true));
    expect(state(await post(emu, fill(refused, "good", { password: "x" })))).toEqual({ username: "good", attributes: { userName: "good" } });
  });

  it.each([["userName", "a/b", SLASH], ["frIndexedString1", undefined, ""]])("in a Page beside a Username Collector, with %s", async (usernameAttribute, bad, failure) => {
    const emu = await journey({ page: "UsernameCollectorNode", node: { usernameAttribute } });
    const first = await post(emu);
    const second = (reply: { body: unknown }) => callbacks(reply)[1]!.input;
    const done = (username: string) => ({ username, attributes: { [usernameAttribute]: "zz one" } });
    expect(state(await post(emu, fill(first, "zz one", { password: "zz two" })))).toEqual(done("zz two"));
    const again: [string, boolean, string[]][] = [["zz one", true, []], ...(bad === undefined ? [] : [[bad, false, [failure]] as [string, boolean, string[]]])];
    for (const [value, only, failed] of again) {
      const page = await post(emu, fill(first, value, { only, password: "zz two" }));
      expect(brief(page)).toEqual(sent(value, failed, only));
      expect(second(page)).toEqual([{ name: "IDToken2", value: "zz two" }]);
      expect(page.provenance.filter((one) => one.kind === "assumed" && one.behavior.includes("echoes an accepted sibling"))).toEqual([]);
      expect(state(await post(emu, fill(page, "zz one")))).toEqual(done("zz two"));
      expect(state(await post(emu, fill(page, "zz one", { password: "zz three" })))).toEqual(done("zz three"));
      const blank = await post(emu, fill(page, "zz one", { password: "" }));
      expect([brief(blank), second(blank)]).toEqual([sent("zz one"), [{ name: "IDToken2", value: "" }]]);
      expect(state(await post(emu, fill(blank, "zz one", { password: "zz two" })))).toEqual(done("zz two"));
    }
  });

  it("in a Page beside a validating password, shows both refusals and then a blank page for the authId", async () => {
    const emu = await journey({ page: "ValidatedPasswordNode", options: { passwordPolicy: { minLength: 8 } } });
    const first = await post(emu);
    expect(callbacks(first).map((one) => one.type)).toEqual(["ValidatedCreateUsernameCallback", "ValidatedCreatePasswordCallback"]);
    const refused = await post(emu, fill(first, "a/b", { password: "x" }));
    expect(brief(refused)).toEqual(sent("a/b", [SLASH]));
    expect(output(callbacks(refused)[1]!).failedPolicies).toHaveLength(1);
    const blank = await post(emu, { authId: (refused.body as { authId: string }).authId });
    expect(brief(blank)).toEqual(sent(""));
    expect(output(callbacks(blank)[1]!).failedPolicies).toEqual([]);
    expect(provenance(refused)).toEqual([IN_PAGE]);
  });

  it("in a Page beside a validating password, takes a good pair as an assumption and faults on a validate-only password", async () => {
    expectEmulationFailure("a validate-only ValidatedPasswordNode answer in a PageNode");
    const emu = await journey({ page: "ValidatedPasswordNode", options: { passwordPolicy: { minLength: 8 } } });
    const first = await post(emu);
    const done = await post(emu, fill(first, "good", { password: "Aa1Aa1Aa1" }));
    // The script reads the transient objectAttributes, which the password made, before the shared one.
    expect(state(done)).toEqual({ username: "good", attributes: { password: "Aa1Aa1Aa1" } });
    expect(provenance(done)).toEqual([IN_PAGE]);
    const asked = fill(first, "good", { password: "Aa1Aa1Aa1" }) as { callbacks: { input: { value: unknown }[] }[] };
    asked.callbacks[1]!.input[1]!.value = true;
    expect((await post(emu, asked as never)).status).toBe(501);
  });

  it("refuses a validateInput that is null, as any that is not a boolean", async () => {
    expectEmulationFailure(/^.*ValidatedUsernameNode configuration.*$/);
    expect((await post(await journey({ node: { validateInput: null } }))).status).toBe(501);
  });

  it.each([true, false])("keeps a name accepted before its page came back (validateInput %s)", async (validateInput) => {
    const emu = await journey({ page: "PasswordCollectorNode", node: { usernameAttribute: "frIndexedString1", validateInput } });
    const first = await post(emu);
    const again = await post(emu, fill(first, "old", { password: "" }));
    expect(callbacks(again)[0]!.input[0]!.value).toBe("old");
    const blank = await post(emu, { authId: (again.body as { authId: string }).authId });
    expect(callbacks(blank)[0]!.input[0]!.value).toBe("");
    const named = (name: string) => ({ username: name, attributes: { frIndexedString1: name } });
    for (const page of [again, blank]) {
      expect(state(await post(emu, fill(page, "", { password: "x" })))).toEqual(named("old"));
      expect(state(await post(emu, fill(page, "new", { password: "x" })))).toEqual(named("new"));
    }
    // The first authId never saw the name.
    expect(state(await post(emu, fill(first, "", { password: "x" })))).toEqual({ username: null, attributes: null });
  });

  it("writes nothing for a validate-only answer", async () => {
    const emu = await journey({ node: { usernameAttribute: "frIndexedString1" } });
    const asked = await post(emu, fill(await post(emu), "asked", { only: true }));
    expect(state(await post(emu, fill(asked, "")))).toEqual({ username: null, attributes: null });
  });

  it.each([true, false])("answered with something other than text (validateInput %s)", async (validateInput) => {
    for (const page of [undefined, "PasswordCollectorNode"] as const) {
      const emu = await journey({ page, node: { validateInput } });
      const first = await post(emu);
      const password = page && "x";
      for (const value of [5, true])
        expect(await post(emu, fill(first, value, { password }))).toMatchObject({ status: 400, body: { code: 400, reason: "Bad Request", message: "Bad Request" } });
      const none = await post(emu, fill(first, null, { password }));
      if (validateInput) expect(brief(none)).toEqual(sent("", [REQUIRED, MIN, TYPE, MIN, MAX]));
      else expect(none).toMatchObject({ status: 401, body: { message: "Login failure" } });
    }
  });

  it("leaves a Page with two that validate unmeasured, and takes one beside one that does not", async () => {
    expectEmulationFailure("a PageNode with more than one ValidatedUsernameNode that validates");
    expect((await post(await journey({ page: "PasswordCollectorNode", siblings: ["other"] }))).status).toBe(501);
    expect((await post(await journey({ page: "PasswordCollectorNode", siblings: ["plain"] }))).status).toBe(200);
    // An ESV decides it as the setting itself would.
    const byEsv = async (value: string) => (await post(await journey({ page: "PasswordCollectorNode", siblings: ["byEsv"], options: { esv: { "esv.validate": value } } }))).status;
    expect([await byEsv("true"), await byEsv("false")]).toEqual([501, 200]);
  });

  it("leaves a Page sibling's own odd answer unmeasured", async () => {
    const emu = await journey({ page: "UsernameCollectorNode" });
    const first = await post(emu);
    expectEmulationFailure(/^.*authenticate callback input shape.*$/);
    for (const value of [5, null]) {
      const body = fill(first, "good", { password: "x" }) as unknown as { callbacks: Callback[] };
      body.callbacks[1]!.input[0]!.value = value;
      expect((await post(emu, body as unknown as JsonValue)).status).toBe(501);
    }
    expect((await post(emu, fill(first, 5, { password: "x" }))).status).toBe(400);
  });

  it.each([["alpha_user", "alpha_role"], ["alpha_role", "alpha_user"]])("under an outer tree on %s, reads the inner tree's own %s", async (outer, inner) => {
    const properties = { alpha_user: { userName: { ...S, title: "Username" } }, alpha_role: { name: { ...S, title: "Name" } } };
    const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: Object.entries(properties).map(([name, props]) => ({ name, schema: { properties: props } })) } }), runner);
    const own = inner === "alpha_user" ? "userName" : "name";
    const make = (usernameAttribute: string) => new JourneyEmulator(new JourneyConfig({
      realm: "alpha",
      trees: {
        t: { entryNodeId: "in", identityResource: `managed/${outer}`, nodes: {
          in: { nodeType: "InnerTreeEvaluatorNode", connections: { true: "show", false: SUCCESS } },
          show: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
        } },
        i: { entryNodeId: "vu", identityResource: `managed/${inner}`, nodes: { vu: { nodeType: "ValidatedUsernameNode", connections: { outcome: SUCCESS } } } },
      },
      nodes: { InnerTreeEvaluatorNode: { in: { tree: "i" } }, ValidatedUsernameNode: { vu: { usernameAttribute, validateInput: true } }, ScriptedDecisionNode: { show: { script: "show", outcomes: ["true"] } } },
      scripts: { show: b64(SHOW) },
    }), runner, idm);
    const start = (usernameAttribute: string) => post(make(usernameAttribute));
    const emu = make(own);
    const first = await post(emu);
    expect(output(callbacks(first)[0]!)).toMatchObject({ prompt: inner === "alpha_user" ? "Username" : "Name" });
    // The answer goes on to the outer tree, sent twice to the same authId too.
    for (const _ of [1, 2]) expect(state(await post(emu, fill(first, "zz inner")))).toEqual({ username: "zz inner", attributes: { [own]: "zz inner" } });
    expect(await start(own === "name" ? "userName" : "name")).toMatchObject({ status: 401, body: { message: "Login failure" } });
  });

  it("faults when another property's declaration would leave AIC on an earlier schema", async () => {
    expectEmulationFailure(/^.*invalid default: alpha_user\/broken.*$/);
    const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: "alpha_user", schema: { properties: { ...PROPERTIES, broken: { ...S, default: 5 } } } }] } }), runner);
    expect((await post(new JourneyEmulator((await journey()).config, runner, idm))).status).toBe(501);
  });

  it.each([false, true])("built by a script with validateOnly %s, says so in its input and hands back the answer's", async (only) => {
    const emu = await journey({ node: { usernameAttribute: "frIndexedString1" }, seed: `if (callbacks.isEmpty()) callbacksBuilder.validatedUsernameCallback("User", {}, ${only});
      else nodeState.putShared("username", JSON.stringify(callbacks.getValidatedUsernameCallbacks()));` });
    const first = await post(emu);
    expect(brief(first)).toEqual(sent("", [], only));
    for (const validateOnly of [false, true]) {
      const shown = state(await post(emu, fill(await post(emu, fill(first, "zz", { only: validateOnly })), ""))) as { username: string };
      expect(JSON.parse(shown.username)).toEqual([{ validateOnly, value: "zz" }]);
    }
  });

  it("collects the property usernameAttribute names", async () => {
    const mail = await journey({ node: { usernameAttribute: "mail" } });
    const first = await post(mail);
    expect(output(callbacks(first)[0]!)).toMatchObject({ prompt: "Email Address", policies: { policyRequirements: ["REQUIRED", "VALID_TYPE", "VALID_EMAIL_ADDRESS_FORMAT"] } });
    expect(brief(await post(mail, fill(first, "")))).toEqual(sent("", [REQUIRED]));
    expect(brief(await post(mail, fill(first, "notmail")))).toEqual(sent("notmail", [EMAIL]));
    expect(state(await post(mail, fill(first, "ok@example.com")))).toEqual({ username: "ok@example.com", attributes: { mail: "ok@example.com" } });
    // No rule refuses an empty optional property, and nothing is written.
    const optional = await journey({ node: { usernameAttribute: "frIndexedString1" } });
    expect(state(await post(optional, fill(await post(optional), "")))).toEqual({ username: null, attributes: null });
    expect(await post(await journey({ node: { usernameAttribute: "zzNoSuch" } }))).toMatchObject({ status: 401, body: { message: "Login failure" } });
    // Unvalidated, the schema is not read at all.
    const plain = await journey({ node: { usernameAttribute: "zzNoSuch", validateInput: false } });
    expect(state(await post(plain, fill(await post(plain), "zz")))).toEqual({ username: "zz", attributes: { zzNoSuch: "zz" } });
  });

  it.each([
    ["a pattern", { node: { usernameAttribute: "coded" } }, "alpha_user.coded declares pattern"],
    ["no title", { node: { usernameAttribute: "untitled" } }, "untitled has no title"],
    ["a key an IDM write faults for", { node: { usernameAttribute: "cond" } }, "conditionalPolicies"],
    ["an ESV nothing names", { node: { usernameAttribute: "&{esv.zz.none}" } }, "esv.zz.none"],
    ["a policy without its parameter", { node: { usernameAttribute: "short" } }, "alpha_user.short policy minimum-length declares minLength undefined"],
    ["a policy whose parameter is no list", { node: { usernameAttribute: "chars" } }, "alpha_user.chars declares cannot-contain-characters without a list of forbiddenChars"],
    ["a policy with a parameter of its own", { node: { usernameAttribute: "extra" } }, "alpha_user.extra declares policy minimum-length with params.other"],
    ["a policy of another kind", { node: { usernameAttribute: "odd" } }, 'alpha_user.odd lists the policy {"policyId":"own-rule"}'],
  ])("faults for %s, until its outcome is declared", async (_name, setup, reason) => {
    expectEmulationFailure(new RegExp(`^.*${reason.replace(/[{}.]/g, "\\$&")}.*$`));
    expect(await post(await journey(setup))).toMatchObject({ status: 501 });
    const declared = await journey({ ...setup, options: { declaredOutcomes: { vu: { outcome: "outcome", shared: { username: "said" } } } } });
    expect(state(await post(declared))).toMatchObject({ username: "said" });
  });

  it("faults where the caller's own policy, or an unmeasured type's spelling, would decide", async () => {
    expectEmulationFailure(/^.*PolicyEvaluator judges whole writes.*$/);
    expectEmulationFailure(/^.*only in spaces or Unicode form.*$/);
    const own = await journey({ policy: true });
    expect((await post(own, fill(await post(own), "x"))).status).toBe(501);
    const other = await journey({ type: "alpha_zone" });
    expect(brief(await post(other, fill(await post(other), "Alice ann\u00e9")))).toEqual(sent("Alice ann\u00e9", [TAKEN]));
    expect((await post(other, fill(await post(other), "alice  ann\u00e9"))).status).toBe(501);
  });
});
