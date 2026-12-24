/** What a test declares about nodes the emulator does not run, and how it names ESVs. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { FAILURE_NODE_ID as FAILURE, SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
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

const PROFILE = { shared: { objectAttributes: { mail: "a@example.com" }, socialId: "s-1" }, transient: { socialToken: "t-1" } };
/** `node` of `type`, whose every outcome in `to` leads on, then a script that shows what state it finds. */
function make(type: string, node: Record<string, JsonValue>, to: string[], options: JourneyOptions, script = SHOW): JourneyEmulator {
  return new JourneyEmulator(
    new JourneyConfig({
      realm: "alpha",
      trees: { t: { entryNodeId: "n", nodes: {
        n: { nodeType: type, connections: Object.fromEntries(to.map((outcome) => [outcome, "show"])) },
        show: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS, false: FAILURE } },
      } } },
      nodes: { [type]: { n: node }, ScriptedDecisionNode: { show: { script: "s", outcomes: ["true", "false"] } } },
      scripts: { s: { evaluatorVersion: "2.0", script: Buffer.from(script).toString("base64") } },
    }),
    runner,
    new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner),
    options,
  );
}
const SHOW = `
  var attributes = nodeState.get("objectAttributes");
  var seen = [attributes && attributes.mail, nodeState.get("socialId"), nodeState.get("socialToken")].join("|");
  if (attributes && callbacks.isEmpty()) attributes.mail = "changed";
  callbacksBuilder.hiddenValueCallback("seen", seen);`;
const post = (emu: JourneyEmulator, body: JsonValue = {}) =>
  emu.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body });
const seen = (body: unknown) => (body as { callbacks: { output: { name: string; value: string }[] }[] }).callbacks[0]!.output.find((one) => one.name === "value")!.value;

describe("declared outcomes with state", () => {
  it.each([
    ["a node type the emulator has no code for", "SocialProviderHandlerNodeV2", {}],
    ["a node type it knows only by its outcomes", "PushWaitNode", {}],
    ["a validated username", "ValidatedUsernameNode", { usernameAttribute: "userName", validateInput: true }],
  ])("%s leaves the declared state for the next node, transient until callbacks go out", async (_name, type, node) => {
    const outcome = type === "SocialProviderHandlerNodeV2" ? "ACCOUNT_EXISTS" : type === "PushWaitNode" ? "DONE" : "outcome";
    const emu = make(type, node, [outcome], { declaredOutcomes: { n: { outcome, ...PROFILE } } });
    const first = await post(emu);
    expect(seen(first.body)).toBe("a@example.com|s-1|t-1");
    expect(first.provenance.filter((one) => one.behavior.startsWith("declared by test")).map((one) => one.kind)).toEqual(["assumed"]);
    expect(seen((await post(emu, first.body)).body)).toMatch(/\|s-1\|$/);
    // The first journey changed its attributes; the declaration is what the next one gets.
    expect(seen((await post(emu)).body)).toBe("a@example.com|s-1|t-1");
  });
  it("a later node's write does not reach the declaration", async () => {
    const show = `callbacksBuilder.hiddenValueCallback("seen", JSON.stringify(nodeState.get("objectAttributes")));`;
    const emu = new JourneyEmulator(new JourneyConfig({
      realm: "alpha",
      trees: { t: { entryNodeId: "n", nodes: {
        n: { nodeType: "ConfigProviderNode", connections: { outcome: "vu" } },
        vu: { nodeType: "ValidatedUsernameNode", connections: { outcome: "show" } },
        show: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
      } } },
      nodes: { ConfigProviderNode: { n: {} }, ValidatedUsernameNode: { vu: { usernameAttribute: "userName" } }, ScriptedDecisionNode: { show: { script: "s", outcomes: ["true"] } } },
      scripts: { s: { evaluatorVersion: "2.0", script: Buffer.from(show).toString("base64") } },
    }), runner, new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner),
    { declaredOutcomes: { n: { outcome: "outcome", shared: { objectAttributes: { mail: "m" } } } } });
    const answer = async (name: string) => {
      const first = (await post(emu)).body as { callbacks: { type: string; input: { value: string }[] }[] };
      expect(first.callbacks[0]!.type).toBe("NameCallback"); // An absent validateInput is false.
      first.callbacks[0]!.input[0]!.value = name;
      return JSON.parse(seen((await post(emu, first as never)).body)) as JsonValue;
    };
    expect(await answer("zz")).toEqual({ mail: "m", userName: "zz" });
    // An accepted empty answer writes nothing, so a name the first journey left behind would show.
    expect(await answer("")).toEqual({ mail: "m" });
  });
  it("a captcha's state arrives with an accepted answer", async () => {
    const node = { apiUri: "https://captcha.example.com", divClass: "g", scoreThreshold: 0.5, siteKey: "k", secretKey: "x", reCaptchaV3: false, disableSubmission: true, jsUri: "https://captcha.example.com/js" };
    const emu = make("product-CaptchaNode", node, ["true"], { declaredOutcomes: { n: { outcome: "true", ...PROFILE } } });
    const first = (await post(emu)).body as { callbacks: { input: { value: string }[] }[] };
    expect((await post(emu, first as never)).status).toBe(401);
    first.callbacks[0]!.input[0]!.value = "token";
    expect(seen((await post(emu, first as never)).body)).toBe("a@example.com|s-1|t-1");
  });
  it("each declared key replaces what was there, and nothing else is touched", async () => {
    const emu = new JourneyEmulator(
      new JourneyConfig({
        realm: "alpha",
        trees: { t: { entryNodeId: "before", nodes: {
          before: { nodeType: "ScriptedDecisionNode", connections: { true: "n" } },
          n: { nodeType: "ConfigProviderNode", connections: { outcome: "after" } },
          after: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
        } } },
        nodes: { ConfigProviderNode: { n: {} }, ScriptedDecisionNode: { before: { script: "b", outcomes: ["true"] }, after: { script: "a", outcomes: ["true"] } } },
        scripts: Object.fromEntries(Object.entries({
          b: `nodeState.putShared("objectAttributes", { sn: "X" }); nodeState.putShared("kept", "k"); outcome = "true";`,
          a: `callbacksBuilder.hiddenValueCallback("seen", JSON.stringify([nodeState.get("objectAttributes").sn, nodeState.get("objectAttributes").mail, nodeState.get("kept")]));`,
        }).map(([id, source]) => [id, { evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") }])),
      }),
      runner,
      new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner),
      { declaredOutcomes: { n: { outcome: "outcome", shared: PROFILE.shared } } },
    );
    expect(JSON.parse(seen((await post(emu)).body))).toEqual([null, "a@example.com", "k"]);
  });
  it("declared objectAttributes read as a node's own, even when a script had put the same object there", async () => {
    // A node leaves a Java map, a script the object it put.
    const seed = (declared: JsonValue) => new JourneyEmulator(
      new JourneyConfig({
        realm: "alpha",
        trees: { t: { entryNodeId: "before", nodes: {
          before: { nodeType: "ScriptedDecisionNode", connections: { true: "n" } },
          n: { nodeType: "ConfigProviderNode", connections: { outcome: "after" } },
          after: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
        } } },
        nodes: { ConfigProviderNode: { n: {} }, ScriptedDecisionNode: { before: { script: "b", outcomes: ["true"] }, after: { script: "a", outcomes: ["true"] } } },
        scripts: Object.fromEntries(Object.entries({
          b: `nodeState.putShared("objectAttributes", { sn: "X" }); outcome = "true";`,
          a: `callbacksBuilder.hiddenValueCallback("seen", String(typeof nodeState.get("objectAttributes").keySet));`,
        }).map(([id, source]) => [id, { evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") }])),
      }),
      runner,
      new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner),
      { declaredOutcomes: { n: { outcome: "outcome", shared: { objectAttributes: declared } } } },
    );
    const same = seen((await post(seed({ sn: "X" }))).body);
    expect(same).toBe(seen((await post(seed({ sn: "Y" }))).body));
    expect(same).toBe("function");
  });
  it("an undeclared node names itself and the option", async () => {
    expectEmulationFailure("node type: SocialProviderHandlerNodeV2");
    expect(await post(make("SocialProviderHandlerNodeV2", {}, ["x"], {}))).toMatchObject({
      status: 501,
      emulation: { message: expect.stringContaining("declare what n does in JourneyOptions.declaredOutcomes") },
    });
  });
  it.each([
    [{ outcome: 1 }, 'declaredOutcomes["n"].outcome must be a string'],
    [{ outcome: "x", state: {} }, 'declaredOutcomes["n"].state unknown field'],
    [{ outcome: "x", shared: [] }, 'declaredOutcomes["n"].shared must be an object'],
    [true, 'declaredOutcomes["n"] must be a string, or an object with an outcome'],
  ])("%j is refused when the emulator is built", (declared, problem) => {
    expect(() => make("InventedNode", {}, ["x"], { declaredOutcomes: { n: declared as never } })).toThrow(problem);
  });
});

describe("ESV names", () => {
  const READ = `callbacksBuilder.hiddenValueCallback("seen", String(systemEnv.getProperty("esv.my.flag")));`;
  const flag = (esv: Record<string, string | null>) =>
    make("MessageNode", { message: { en: "&{esv.my.flag}" } }, ["true"], { esv }, READ);
  it.each([["esv.my.flag"], ["my.flag"]])("%s names the ESV for scripts and node configuration", async (name) => {
    const emu = flag({ [name]: "on" });
    const first = (await post(emu)).body as { callbacks: { input?: { value: unknown }[] }[] };
    expect(JSON.stringify(first)).toContain('"on"');
    first.callbacks.find((one) => one.input)!.input![0]!.value = 0;
    expect(seen((await post(emu.fork(), first as never)).body)).toBe("on");
  });
  it.each([
    [{ "esv.my.flag": "a", "my.flag": "b" }, "esv names esv.my.flag twice"],
    [{ "esv-my-flag": "a" }, 'looks like a management API id'],
  ])("%j is refused when the emulator is built", (esv, problem) => {
    expect(() => flag(esv as never)).toThrow(problem);
  });
});
