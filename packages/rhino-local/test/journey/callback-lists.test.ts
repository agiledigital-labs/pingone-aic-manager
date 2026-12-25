/** How the list each callback getter returns is written out (docs/api/25-journey-runtime.md, "Validated Username", 2026-12-24). */
import { expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { runCase } from "../../src/bindings/run.ts";
import { useRunner } from "../../src/harness/index.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator } from "../../src/journey/index.ts";
import type { JsonValue } from "../../src/protocol.ts";

const jvm = useRunner();
/** What builds the callback, its `JSON.stringify` and its `String`, as the probe printed them. A number is not here: the engine does not send its callback. */
const LISTS: Record<string, [string, string, string?]> = {
  getNameCallbacks: ['nameCallback("N")', '["zz"]', "[zz]"],
  getPasswordCallbacks: ['passwordCallback("P", false)', '["zz"]', "[zz]"],
  getTextInputCallbacks: ['textInputCallback("T")', '["zz"]', "[zz]"],
  getChoiceCallbacks: ['choiceCallback("C", ["a", "b"], 0, false)', "[[0]]"], // Its text is a Java array's identity, a new one each time.
  getStringAttributeInputCallbacks: ['stringAttributeInputCallback("s", "S", "v", false)', '["v"]', "[v]"],
  getBooleanAttributeInputCallbacks: ['booleanAttributeInputCallback("b", "B", true, false)', "[true]", "[true]"],
  getHiddenValueCallbacks: ['hiddenValueCallback("h", "v")', '{"h":"h"}', '{ "h": "h" }'],
  getTermsAndConditionsCallbacks: ['termsAndConditionsCallback("1", "t", "d")', "[false]", "[false]"],
  getValidatedPasswordCallbacks: ['validatedPasswordCallback("V", false, {}, false)', '[{"validateOnly":false,"value":"zz"}]', "[{validateOnly=false, value=zz}]"],
  getValidatedUsernameCallbacks: ['validatedUsernameCallback("U", {}, false)', '[{"validateOnly":false,"value":"zz"}]', "[{validateOnly=false, value=zz}]"],
};

it("gives a choice as an array of indexes, which equals no index", async () => {
  const script = `var one = callbacks.getChoiceCallbacks()[0]; if (one !== 1 && one != 1 && one[0] === 1 && one.length === 1) action.goTo("true"); else action.goTo("false");`;
  const result = await runCase(jvm.runner, { name: "choice", outcomes: ["true", "false"], script, given: { callbacks: [{ type: "ChoiceCallback", value: 1 }] }, expect: { outcome: "true" } });
  expect(result.verdict.mismatches).toEqual([]);
});

it("stringifies every list as AIC does", async () => {
  const names = Object.keys(LISTS);
  const source = `if (callbacks.isEmpty()) { ${names.map((name) => `callbacksBuilder.${LISTS[name]![0]};`).join(" ")} } else {
    callbacksBuilder.hiddenValueCallback("state", JSON.stringify([${names.map((name) => `[JSON.stringify(callbacks.${name}()), JSON.stringify({ v: callbacks.${name}() }), String(callbacks.${name}())]`).join(", ")}])); }`;
  const emu = new JourneyEmulator(new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "s", nodes: { s: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } } } } },
    nodes: { ScriptedDecisionNode: { s: { script: "s", outcomes: ["true"] } } },
    scripts: { s: { evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") } },
  }), jvm.runner, new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), jvm.runner));
  const post = async (body: JsonValue) => (await emu.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body })).body as
    { callbacks: { type: string; input: { value: JsonValue }[]; output: { name: string; value: JsonValue }[] }[] };
  const first = await post({});
  const typed = new Set(["NameCallback", "PasswordCallback", "TextInputCallback", "ValidatedCreatePasswordCallback", "ValidatedCreateUsernameCallback"]);
  for (const one of first.callbacks) if (typed.has(one.type)) one.input[0]!.value = "zz";
  const shown = JSON.parse(String((await post(first as unknown as JsonValue)).callbacks[0]!.output.find((one) => one.name === "value")!.value)) as string[][];
  names.forEach((name, i) => {
    const [, json, text] = LISTS[name]!;
    expect(shown[i]!.slice(0, 2), name).toEqual([json, `{"v":${json}}`]);
    if (text !== undefined) expect(shown[i]![2], name).toBe(text);
  });
});
