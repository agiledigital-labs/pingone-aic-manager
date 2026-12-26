/** A Configuration Provider node runs its script, then the node it wraps (measured 2026-12-27, docs/api/25). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, type JourneyOptions } from "../../src/journey/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

type Wire = { type: string; input?: { name: string; value: JsonValue }[]; output: { name: string; value: JsonValue }[] };
const encode = (source: string) => Buffer.from(source).toString("base64");
const report = (label: string) => `callbacksBuilder.hiddenValueCallback('end','${label} '+JSON.stringify({x:nodeState.get('x'),u:nodeState.get('username'),a:nodeState.get('authLevel')}));`;

function journey(nodeType: string, source: string, { wired = true, options = {}, script = {} }: { wired?: boolean; options?: JourneyOptions; script?: Record<string, JsonValue> } = {}) {
  const config = new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "p", nodes: {
      p: { nodeType: "ConfigProviderNode", connections: { outcome: "ok", true: "ok", false: "ok", ...(wired ? { CONFIGURATION_FAILED: "bad" } : {}) } },
      ok: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
      bad: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
    } } },
    nodes: {
      ConfigProviderNode: { p: { nodeType, script: "cp", scriptInputs: ["*"] } },
      ScriptedDecisionNode: { ok: { script: "ok", outcomes: ["true"] }, bad: { script: "bad", outcomes: ["true"] } },
    },
    scripts: {
      cp: { evaluatorVersion: "2.0", context: "CONFIG_PROVIDER_NODE_NEXT_GEN", name: "cp", script: encode(source), ...script },
      ok: { evaluatorVersion: "2.0", script: encode(report("ok")) },
      bad: { evaluatorVersion: "2.0", script: encode(report("failed")) },
    },
  });
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner);
  const emulator = new JourneyEmulator(config, runner, idm, options);
  return (body: JsonValue = {}) => emulator.request({
    method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, headers: { "X-Probe": ["h"] }, body });
}
const callbacks = (result: { body: unknown }) => (result.body as { callbacks: Wire[] }).callbacks;
const shown = (result: { body: unknown }) => callbacks(result)[0]!.output.find((field) => field.name === "value")?.value;
const X = "nodeState.putShared('x','set');";

describe("ConfigProviderNode", () => {
  it("shows the wrapped MessageNode with the script's config, and runs the script again on the answer", async () => {
    const send = journey("MessageNode", "nodeState.putShared('x',(nodeState.get('x')||'')+(callbacks.isEmpty()?'first ':'again'));config={message:{en:'hi '+realm+' '+requestHeaders.get('x-probe')}};");
    const first = await send();
    expect(callbacks(first).map(({ type }) => type)).toEqual(["TextOutputCallback", "ConfirmationCallback"]);
    expect(callbacks(first)[0]!.output[0]).toEqual({ name: "message", value: "hi /alpha [h]" });
    const body = structuredClone(first.body) as { callbacks: Wire[] };
    body.callbacks[1]!.input![0]!.value = 0;
    expect(shown(await send(body as unknown as JsonValue))).toBe('ok {"x":"first again","u":null,"a":0}');
  });
  it("resumes a wrapped collector", async () => {
    const send = journey("UsernameCollectorNode", `${X}config={zzz:1};`);
    const first = await send();
    expect(callbacks(first).map(({ type }) => type)).toEqual(["NameCallback"]);
    const body = structuredClone(first.body) as { callbacks: Wire[] };
    body.callbacks[0]!.input![0]!.value = "zed";
    expect(shown(await send(body as unknown as JsonValue))).toBe('ok {"x":"set","u":"zed","a":0}');
  });
  it.each<[string, string, string, string]>([
    ["a state the wrapped node sets", "SetStateNode", "config={attributes:{x:'fromnode'}};", 'ok {"x":"fromnode","u":null,"a":0}'],
    ["no state to set", "SetStateNode", "config={};", 'ok {"x":"set","u":null,"a":0}'],
    ["a number", "ModifyAuthLevelNode", "config={authLevelIncrement:5};", 'ok {"x":"set","u":null,"a":5}'],
    ["a number as text", "ModifyAuthLevelNode", "config={authLevelIncrement:'5'};", 'ok {"x":"set","u":null,"a":5}'],
    ["text that is no number", "ModifyAuthLevelNode", "config={authLevelIncrement:'abc'};", 'failed {"x":"set","u":null,"a":0}'],
    ["a missing required value", "ModifyAuthLevelNode", "config={};", 'failed {"x":"set","u":null,"a":0}'],
    ["a throw", "MessageNode", "throw new Error('no');", 'failed {"x":"set","u":null,"a":0}'],
    ["no config", "MessageNode", "", 'failed {"x":"set","u":null,"a":0}'],
    ["a config that is no map", "MessageNode", "config='s';", 'failed {"x":"set","u":null,"a":0}'],
    ["a decision script's names, which this context lacks", "MessageNode", "config={message:{en:typeof sharedState+typeof auditEntryDetail}};sharedState.get('x');", 'failed {"x":"set","u":null,"a":0}'],
  ])("%s", async (_name, type, source, expected) => {
    expect(shown(await journey(type, X + source)())).toBe(expected);
  });
  it("answers an empty 500 when CONFIGURATION_FAILED is not wired", async () => {
    expect(await journey("MessageNode", "throw new Error('no');", { wired: false })()).toMatchObject({ status: 500, rawBody: "" });
  });
  it("fails the login for a wrapped ChoiceCollectorNode, whose outcomes AM lists without its choices", async () => {
    const send = journey("ChoiceCollectorNode", "config={choices:['a','b'],defaultChoice:'b',prompt:'Pick'};");
    expect(await send()).toMatchObject({ status: 401, body: { message: "Login failure" } });
  });
  it("runs the script of a node whose outcome is declared, and keeps both states", async () => {
    const options = { declaredOutcomes: { p: { outcome: "outcome", shared: { username: "zed" } } } };
    expect(shown(await journey("EmailTemplateNode", `${X}config={};`, { options })())).toBe('ok {"x":"set","u":"zed","a":0}');
    expect(shown(await journey("EmailTemplateNode", `${X}throw 1;`, { options })())).toBe('failed {"x":"set","u":null,"a":0}');
  });
  it.each<[JsonValue, number | "failed"]>([["+5", 5], ["-5", -5], [5.5, 5], [-5.5, -5], [" 5", "failed"], ["5.0", "failed"], ["+", "failed"]])("reads the number %j as %s", async (number, expected) => {
    expect(shown(await journey("ModifyAuthLevelNode", `config={authLevelIncrement:${JSON.stringify(number)}};`)()))
      .toBe(expected === "failed" ? 'failed {"x":null,"u":null,"a":0}' : `ok {"x":null,"u":null,"a":${expected}}`);
  });
  it("fails loudly on a number no int holds", async () => {
    expectEmulationFailure(/^.*authLevelIncrement out of range.*$/s);
    expect(await journey("ModifyAuthLevelNode", "config={authLevelIncrement:3e9};")()).toMatchObject({ status: 501 });
  });
  it.each<[string, RegExp, Record<string, JsonValue>?]>([
    ["EmailTemplateNode", /^.*wrapped by a ConfigProviderNode: EmailTemplateNode.*$/s],
    ["PageNode", /^.*wrapped by a ConfigProviderNode: PageNode.*$/s],
    ["MessageNode", /^.*whose context is OIDC_CLAIMS.*$/s, { context: "OIDC_CLAIMS" }],
  ])("fails loudly on %s: %s", async (type, message, script) => {
    expectEmulationFailure(message);
    expect(await journey(type, "config={};", script ? { script } : {})()).toMatchObject({ status: 501 });
  });
});
