/** What a test declares about nodes the emulator does not run, and how it names ESVs. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { FAILURE_NODE_ID as FAILURE, SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, type DeclaredOutcome, type DeclaredOutcomes, type JourneyOptions } from "../../src/journey/index.ts";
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
    ["a node type the emulator has no code for", "PingOneProtectEvaluationNode", {}],
    ["a social login", "SocialProviderHandlerNodeV2", {}],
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
    expectEmulationFailure("node type: PingOneProtectEvaluationNode");
    expect(await post(make("PingOneProtectEvaluationNode", {}, ["x"], {}))).toMatchObject({
      status: 501,
      emulation: { message: expect.stringContaining("declare what n does in JourneyOptions.declaredOutcomes") },
    });
  });
  it.each([
    [{ outcome: 1 }, 'declaredOutcomes["n"].outcome must be a string'],
    [{ outcome: "x", state: {} }, 'declaredOutcomes["n"].state unknown field'],
    [{ outcome: "x", shared: [] }, 'declaredOutcomes["n"].shared must be an object'],
    [true, 'declaredOutcomes["n"] must be a string, an object with an outcome, or a list'],
    [[], 'declaredOutcomes["n"] must hold an outcome for each visit'],
    [["x", { outcome: "x", shared: 1 }], 'declaredOutcomes["n"][1].shared must be an object'],
    [["x", ["y"]], 'declaredOutcomes["n"][1] must be'],
  ])("%j is refused when the emulator is built", (declared, problem) => {
    expect(() => make("InventedNode", {}, ["x"], { declaredOutcomes: { n: declared as never } })).toThrow(problem);
  });
});

describe("declared outcomes for each visit", () => {
  // A journey that tries again: the script shows the state, then goes back to the node.
  const loop = (visits: DeclaredOutcomes, type = "PingOneProtectEvaluationNode", node: Record<string, JsonValue> = {}, [back, on]: string[] = ["again", "done"]) => new JourneyEmulator(new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "n", nodes: {
      n: { nodeType: type, connections: { [back!]: "show", ...(on ? { [on]: "end" } : {}) } },
      show: { nodeType: "ScriptedDecisionNode", connections: { true: "n" } },
      end: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
    } } },
    nodes: { [type]: { n: node }, ScriptedDecisionNode: { show: { script: "s", outcomes: ["true"] }, end: { script: "e", outcomes: ["true"] } } },
    scripts: {
      s: { evaluatorVersion: "2.0", script: Buffer.from(`if (callbacks.isEmpty()) callbacksBuilder.hiddenValueCallback("seen", String(nodeState.get("socialId"))); else outcome = "true";`).toString("base64") },
      e: { evaluatorVersion: "2.0", script: Buffer.from(`callbacksBuilder.hiddenValueCallback("seen", "end " + nodeState.get("socialId"));`).toString("base64") },
    },
  }), runner, new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner), { declaredOutcomes: { n: visits } });
  const again = (socialId: string, outcome = "again"): DeclaredOutcome => ({ outcome, shared: { socialId } });

  it("a list gives each visit its own outcome and state, in this journey and the next", async () => {
    const emu = loop([again("one"), again("two"), "done"]);
    for (let journey = 0; journey < 2; journey += 1) {
      const first = await post(emu);
      const second = await post(emu, first.body);
      const third = await post(emu, second.body);
      expect([first, second, third].map((one) => seen(one.body))).toEqual(["one", "two", "end two"]);
      // An earlier answer sent again goes on from there, not from the last visit.
      expect(seen((await post(emu, first.body)).body)).toBe("two");
    }
  });
  it("a visit past the end of the list is a fault that says so", async () => {
    expectEmulationFailure("declared outcome for visit 2 to n");
    const emu = loop([again("one")]);
    expect(await post(emu, (await post(emu)).body)).toMatchObject({ status: 501, emulation: { message: expect.stringContaining("lists 1") } });
  });
  it.each(["constructor", "toString"])("counts from the first visit to a node called %s", async (id) => {
    const type = "PingOneProtectEvaluationNode";
    const emu = new JourneyEmulator(new JourneyConfig({
      realm: "alpha", trees: { t: { entryNodeId: "a", nodes: {
        a: { nodeType: type, connections: { next: id } }, [id]: { nodeType: type, connections: { next: "show" } },
        show: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
      } } },
      nodes: { [type]: { a: {}, [id]: {} }, ScriptedDecisionNode: { show: { script: "s", outcomes: ["true"] } } },
      scripts: { s: { evaluatorVersion: "2.0", script: Buffer.from(`callbacksBuilder.hiddenValueCallback("seen", String(nodeState.get("socialId")));`).toString("base64") } },
    }), runner, new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner), { declaredOutcomes: { a: "next", [id]: [again("one", "next")] } });
    expect(seen((await post(emu)).body)).toBe("one");
  });
  it("one outcome that is not in a list answers every visit", async () => {
    const emu = loop(again("one"));
    let { body } = await post(emu);
    for (let visit = 0; visit < 3; visit += 1) ({ body } = await post(emu, body));
    expect(seen(body)).toBe("one");
  });
  it("counts the visits of a node the emulator knows, and a captcha's only once it is answered", async () => {
    const vu = loop([again("one", "outcome"), again("two", "outcome")], "ValidatedUsernameNode", { usernameAttribute: "userName", validateInput: true }, ["outcome"]);
    expect(seen((await post(vu, (await post(vu)).body)).body)).toBe("two");
    const node = { apiUri: "https://captcha.example.com", divClass: "g", scoreThreshold: 0.5, siteKey: "k", secretKey: "x", reCaptchaV3: false, disableSubmission: true, jsUri: "https://captcha.example.com/js" };
    const emu = loop([again("one", "false"), "true"], "product-CaptchaNode", node, ["false", "true"]);
    const answered = async (from: JsonValue): Promise<JsonValue> => {
      const asked = structuredClone(from) as { callbacks: { input: { value: string }[] }[] };
      asked.callbacks[0]!.input[0]!.value = "token";
      return (await post(emu, asked as never)).body as JsonValue;
    };
    const shown = await answered((await post(emu)).body as JsonValue);
    expect(seen(shown)).toBe("one");
    expect(seen(await answered((await post(emu, shown)).body as JsonValue))).toBe("end one");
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
  it("esvUndeclared takes two values", () => {
    expect(() => make("MessageNode", {}, ["true"], { esvUndeclared: "null" as never })).toThrow('esvUndeclared must be "error" or "absent"');
  });
});
