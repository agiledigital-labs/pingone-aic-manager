/** Journey emulator gaps, round 8 (measured 2026-12-29); generic trees only. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator } from "../../src/journey/index.ts";
import { FAILURE_NODE_ID as FAILURE, SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

const ECHO = { type: "text/javascript", source: "(function(){return {content:request.content,q:request.additionalParameters};})();" };
/** What `expression` gives in a one-node journey, over an IDM with an endpoint that echoes its request. */
async function value(expression: string): Promise<unknown> {
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] }, endpoints: { echo: ECHO } }), runner);
  const source = `var r;try{r=${expression};}catch(e){r='threw '+String(e.message||e);}callbacksBuilder.hiddenValueCallback('r',JSON.stringify(r));`;
  const engine = new JourneyEmulator(new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "n", nodes: { n: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS, false: FAILURE } } } } },
    nodes: { ScriptedDecisionNode: { n: { script: "s", outcomes: ["true", "false"] } } },
    scripts: { s: { evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") } },
  }), runner, idm);
  const result = await engine.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body: {} });
  expect(result).toMatchObject({ status: 200 });
  const { callbacks } = result.body as unknown as { callbacks: { output: { name: string; value: string }[] }[] };
  return JSON.parse(callbacks[0]!.output.find((field) => field.name === "value")!.value);
}
const action = (args: string) => value(`openidm.action('endpoint/echo','go',${args})`);

describe("openidm.action from a journey script (doc 12)", () => {
  it.each([
    ["at the top", "{a:undefined,b:1}", { a: null, b: 1 }],
    ["in a nested object", "{a:{b:{c:undefined}}}", { a: { b: { c: null } } }],
    ["in an array", "{a:[1,undefined,{b:undefined}]}", { a: [1, null, { b: null }] }],
  ])("sends undefined %s of its content as null", async (_where, content, received) => {
    expect(await action(`${content},{}`)).toEqual({ content: received, q: {} });
  });
  it("leaves out a parameter that is undefined or null", async () => {
    expect(await action("{},{p:undefined,n:null,q:'1'}")).toEqual({ content: {}, q: { q: "1" } });
  });
  it("sends a number or a boolean as Java's text of it", async () => {
    expect(await action("{},{p:1,q:1.5,r:-0,s:0/0,t:true}")).toEqual({ content: {}, q: { p: "1.0", q: "1.5", r: "-0.0", s: "NaN", t: "true" } });
  });
  it.each([
    ["{p:{z:null}}", "{z=null}", "p"],
    ["{p:{}}", "{}", "p"],
    ["{p:{z:'a',y:[1,'b']}}", "{z=a, y=[1.0, b]}", "p"],
    ["{p:[null,1,true]}", "[null, 1.0, true]", "p"],
    ["{b:{z:1},a:[1]}", "{z=1.0}", "b"],
  ])("refuses the parameters %s, which a script can catch", async (params, text, name) => {
    expect(await action(`{},${params}`)).toBe(`threw The value '${text}' for additional parameter '${name}' is not of expected type String`);
  });
  it("refuses a numeric key, whatever its value", async () => {
    for (const params of ["{0:null,q:'x'}", "{0:'z'}"])
      expect(await action(`{},${params}`)).toMatch(/^threw class java\.lang\.Integer cannot be cast to class java\.lang\.String \(/);
  });
  it("sends the numbers JSON has no form for as text, and -0 as 0", async () => {
    expect(await action("{a:Infinity,b:-Infinity,c:-0,d:[NaN]},{}")).toEqual({ content: { a: "Infinity", b: "-Infinity", c: 0, d: ["NaN"] }, q: {} });
  });
  it.each([
    ["undefined", "string,string,org.mozilla.javascript.Undefined"],
    ["undefined,{}", "string,string,org.mozilla.javascript.Undefined,object"],
    ["{},undefined", "string,string,object,org.mozilla.javascript.Undefined"],
    ["{},{},undefined", "string,string,object,object,org.mozilla.javascript.Undefined"],
  ])("finds no method for %s", async (args, types) => {
    expect(await action(args)).toContain(`IdmIntegrationServiceScriptWrapper.action(${types}).`);
  });
  it("takes null for its params", async () => {
    expect(await action("{},null")).toEqual({ content: {}, q: {} });
  });
  it("does not run a getter among the parameters", async () => {
    await expect(action("{},(function(){var o={n:null};Object.defineProperty(o,'p',{enumerable:true,get:function(){return 'g';}});return o;})()")).rejects.toThrow();
    expectEmulationFailure(/^.*accessor property.*$/s);
  });
});
