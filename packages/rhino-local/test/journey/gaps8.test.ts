/** Journey emulator gaps, round 8 (measured 2026-12-29); generic trees only. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator } from "../../src/journey/index.ts";
import { FAILURE_NODE_ID as FAILURE, SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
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
});
