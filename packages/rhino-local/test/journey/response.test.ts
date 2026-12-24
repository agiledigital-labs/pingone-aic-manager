/**
 * How a scripted decision routes and what the authenticate response carries besides callbacks:
 * the global `outcome`, withHeader / withStage / withDescription, the failure URL, the redirect
 * callback, and a request that already has a session (docs/api/25-journey-runtime.md, measured
 * 2026-12-24 with scripts/experiment-journey-outcome-response.sh).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RhinoRunner } from "../../src/runner.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, journeyHttp, type JourneyOptions } from "../../src/journey/index.ts";
import type { AuthenticateRequest, TreeDocument } from "../../src/journey/types.ts";
import { SUCCESS_NODE_ID as SUCCESS, FAILURE_NODE_ID as FAILURE } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import type { JsonValue } from "../../src/protocol.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

type Step = {
  type?: string;
  /** The script of a scripted decision, else the node's configuration. */
  node: string | Record<string, unknown>;
  outcomes?: string[];
  to: Record<string, string>;
};
type Trees = Record<string, { steps: Record<string, Step>; flags?: Partial<TreeDocument> }>;
/** Trees whose entry is their first step. */
function make(trees: Trees, options: JourneyOptions = {}): JourneyEmulator {
  const nodes: Record<string, Record<string, Record<string, unknown>>> = {};
  const scripts: Record<string, { evaluatorVersion: string; script: string }> = {};
  const documents: Record<string, TreeDocument> = {};
  for (const [name, { steps, flags }] of Object.entries(trees)) {
    for (const [id, step] of Object.entries(steps)) {
      const type = step.type ?? "ScriptedDecisionNode";
      if (typeof step.node === "string")
        scripts[id] = {
          evaluatorVersion: "2.0",
          script: Buffer.from(step.node).toString("base64"),
        };
      (nodes[type] ??= {})[id] =
        typeof step.node === "string"
          ? { script: id, outcomes: step.outcomes ?? Object.keys(step.to) }
          : step.node;
    }
    documents[name] = {
      entryNodeId: Object.keys(steps)[0] ?? SUCCESS,
      nodes: Object.fromEntries(
        Object.entries(steps).map(([id, step]) => [
          id,
          { nodeType: step.type ?? "ScriptedDecisionNode", connections: step.to },
        ]),
      ),
      ...flags,
    };
  }
  return new JourneyEmulator(
    new JourneyConfig({ realm: "alpha", trees: documents, nodes, scripts }),
    runner,
    new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner),
    options,
  );
}
const post = (
  emu: JourneyEmulator,
  body: JsonValue = {},
  extra: { tree?: string; query?: Record<string, string>; cookies?: Record<string, string> } = {},
) =>
  emu.request({
    method: "POST",
    path: "authenticate",
    query: { authIndexType: "service", authIndexValue: extra.tree ?? "main", ...extra.query },
    body,
    ...(extra.cookies ? { cookies: extra.cookies } : {}),
  } satisfies AuthenticateRequest);
const LOGIN_FAILURE = { code: 401, reason: "Unauthorized", message: "Login failure" };
const TEXT = "callbacksBuilder.textOutputCallback(0, 't');";

describe("global outcome", () => {
  const route = async (source: string) => {
    const mark = (id: string): Step => ({
      node: `callbacksBuilder.hiddenValueCallback('route', '${id}');`,
      to: { true: SUCCESS },
    });
    const result = await post(
      make({
        main: {
          steps: {
            // "5" and "null" are declared so a value turned into text would route.
            one: { node: source, to: { true: "t", false: "f", "5": "f", null: "f", "": "f" } },
            t: mark("t"),
            f: mark("f"),
          },
        },
      }),
    );
    if (result.status === 401) {
      expect(result.body).toEqual(LOGIN_FAILURE);
      return 401;
    }
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return /"value":"([tf])"/.exec(JSON.stringify(result.body))?.[1];
  };
  // Routes to "false", so an outcome that is ignored, or defaulted to true, fails.
  it.each([
    ["bare assignment", `outcome = "false";`],
    ["var", `var outcome = "false";`],
    ["assignment inside a function", `(function () { outcome = "false"; })();`],
    ["this.outcome", `this.outcome = "false";`],
    ["concatenated string", `var f = "fal"; outcome = f + "se";`],
    ["Java string", `outcome = java.lang.String.valueOf("false");`],
    ["goTo before another assignment", `action.goTo("false"); outcome = "true";`],
    ["goTo after another assignment", `outcome = "true"; action.goTo("false");`],
    ["goTo then null", `action.goTo("false"); outcome = null;`],
    ["an Action without goTo", `action.withHeader("h"); outcome = "false";`],
    [
      "reading it after goTo",
      `action.goTo("true"); if (typeof outcome === "undefined") action.goTo("false");`,
    ],
  ])("%s routes false", async (_name, source) => {
    expect(await route(source)).toBe("f");
  });
  it("the other value routes true", async () => {
    expect(await route(`outcome = "true";`)).toBe("t");
  });
  it.each([
    ["const", `const outcome = "false";`],
    ["a boolean", `outcome = false;`],
    ["a number", `outcome = 5;`],
    ["a String object", `outcome = new String("false");`],
    ["an empty string", `outcome = "";`],
    ["null", `outcome = null;`],
    ["nothing", `1 + 1;`],
    ["the completion value", `"false";`],
    ["an undeclared name", `outcome = "nope";`],
    ["an undeclared goTo beside a good assignment", `action.goTo("nope"); outcome = "false";`],
    ["a throw after assigning", `outcome = "false"; throw new Error("x");`],
  ])("%s fails the journey", async (_name, source) => {
    expect(await route(source)).toBe(401);
  });

  // The tenant answers 401; the engine cannot parse `let`, and says so rather than answer plainly.
  it("let does not compile, which is loud", async () => {
    const cause = "journey script compilation failure";
    expectEmulationFailure(cause);
    expect(
      await post(
        make({
          main: { steps: { one: { node: `let outcome = "true";`, to: { true: SUCCESS } } } },
        }),
      ),
    ).toMatchObject({ status: 501, emulation: { missing: [cause] } });
  });

  it("queued callbacks go out first; the assignment routes on the second pass", async () => {
    const emu = make({
      main: {
        steps: {
          one: {
            node: `if (callbacks.isEmpty()) { ${TEXT} } outcome = "false";`,
            to: { true: SUCCESS, false: "f" },
          },
          f: { node: "callbacksBuilder.textOutputCallback(0, 'reached');", to: { true: SUCCESS } },
        },
      },
    });
    const first = await post(emu);
    expect(JSON.stringify(first.body)).toContain('"value":"t"');
    expect(JSON.stringify((await post(emu, first.body)).body)).toContain('"value":"reached"');
  });

  it("drops the Action's error message, which goTo keeps", async () => {
    const run = async (source: string) =>
      (await post(make({ main: { steps: { one: { node: source, to: { false: FAILURE } } } } })))
        .body;
    expect(await run(`action.withErrorMessage("m"); outcome = "false";`)).toEqual(LOGIN_FAILURE);
    expect(await run(`action.withErrorMessage("m"); action.goTo("false");`)).toMatchObject({
      message: "m",
    });
  });

  it("drops the Action's session properties, which goTo keeps", async () => {
    const run = async (route: string) =>
      await post(
        make({
          main: {
            steps: {
              one: {
                node: `nodeState.putShared("username", "alice"); action.putSessionProperty("zz", "1"); ${route}`,
                to: { true: SUCCESS },
              },
            },
          },
        }),
      );
    const kept = await run(`action.goTo("true");`);
    expect(kept.session?.properties).toEqual({ zz: "1" });
    const dropped = await run(`outcome = "true";`);
    expect(dropped.status).toBe(200);
    expect(dropped.session).toBeUndefined();
  });
});

describe("withHeader, withStage and withDescription", () => {
  const send = (source: string) =>
    post(
      make({
        main: {
          steps: {
            one: { node: source, to: { true: "two", false: FAILURE } },
            two: { node: TEXT, to: { true: SUCCESS } },
          },
        },
      }),
    );
  const fields = (body: unknown) => {
    const { authId: _a, callbacks: _c, ...rest } = body as Record<string, unknown>;
    return rest;
  };
  it.each([
    [
      "all three",
      `${TEXT} action.withHeader("h").withStage("s").withDescription("d");`,
      { header: "h", stage: "s", description: "d" },
    ],
    ["before the callback", `action.withHeader("h"); ${TEXT}`, { header: "h" }],
    [
      "with a goTo the callback supersedes",
      `${TEXT} action.goTo("true").withStage("s");`,
      { stage: "s" },
    ],
    ["the last call", `${TEXT} action.withHeader("one").withHeader("two");`, { header: "two" }],
    [
      "a number and a boolean as text",
      `${TEXT} action.withHeader(5).withStage(true);`,
      { header: "5", stage: "true" },
    ],
    [
      "JSON text verbatim",
      `${TEXT} action.withStage(JSON.stringify({ a: "b" }));`,
      { stage: '{"a":"b"}' },
    ],
    [
      "nothing for an empty string or null, which clear an earlier value",
      `${TEXT} action.withHeader("h").withHeader(null).withStage("s").withStage("").withDescription(1.5);`,
      { description: "1.5" },
    ],
    [
      "any other script value as its text",
      `${TEXT} action.withHeader(NaN).withStage(undefined).withDescription({ a: 1 });`,
      { header: "NaN", stage: "undefined", description: "[object Object]" },
    ],
    [
      "String and Number objects and a regular expression as their text",
      `${TEXT} action.withHeader(new String("x")).withStage(new Number(5)).withDescription(/a/g);`,
      { header: "x", stage: "5", description: "/a/g" },
    ],
    ["a list as its text", `${TEXT} action.withHeader(["a"]).withStage(-0);`, { header: "a", stage: "0" }],
    ["no error message", `${TEXT} action.withHeader("h").withErrorMessage("m");`, { header: "h" }],
  ])("sends %s", async (_name, source, expected) => {
    const result = await send(source);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(fields(result.body)).toEqual(expected);
  });
  it("sends none of them on the next node's callbacks or on a 401", async () => {
    const next = await send(`action.withHeader("h").withStage("s").goTo("true");`);
    expect(next.status).toBe(200);
    expect(fields(next.body)).toEqual({});
    expect((await send(`action.withHeader("h").goTo("false");`)).body).toEqual(LOGIN_FAILURE);
  });
  it("does not repeat them on the node's next pass", async () => {
    const emu = make({
      main: {
        steps: {
          one: {
            node: `if (callbacks.isEmpty()) action.withHeader("h"); ${TEXT}`,
            to: { true: SUCCESS },
          },
        },
      },
    });
    const first = await post(emu);
    expect(fields(first.body)).toEqual({ header: "h" });
    const { header: _h, ...answer } = first.body as Record<string, JsonValue>;
    expect(fields((await post(emu, answer)).body)).toEqual({});
  });
  it("a Page sends its own, never its child's", async () => {
    const page = (own: Record<string, unknown>) => {
      const child = Buffer.from(`${TEXT} action.withHeader("child").withStage("child");`).toString(
        "base64",
      );
      return post(
        new JourneyEmulator(
          new JourneyConfig({
            realm: "alpha",
            trees: {
              main: {
                entryNodeId: "p",
                nodes: { p: { nodeType: "PageNode", connections: { true: SUCCESS } } },
              },
            },
            nodes: {
              PageNode: { p: { nodes: [{ _id: "c", nodeType: "ScriptedDecisionNode" }], ...own } },
              ScriptedDecisionNode: { c: { script: "c", outcomes: ["true"] } },
            },
            scripts: { c: { evaluatorVersion: "2.0", script: child } },
          }),
          runner,
          new IdmEmulator(
            new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }),
            runner,
          ),
        ),
      );
    };
    expect(fields((await page({})).body)).toEqual({});
    expect(fields((await page({ stage: "own", pageHeader: { en: "own" } })).body)).toEqual({
      stage: "own",
      header: "own",
    });
  });
});

describe("an error message set beside callbacks", () => {
  const TWO = (second: string) =>
    `if (callbacks.isEmpty()) { ${TEXT} action.withErrorMessage("first"); } else { ${second} }`;
  const answered = async (emu: JourneyEmulator) => {
    const first = await post(emu);
    expect(JSON.stringify(first.body)).not.toContain("first");
    return (await post(emu, first.body)).body;
  };
  it.each([
    [`action.goTo("false");`, "first"],
    [`outcome = "false";`, "first"],
    [`action.goTo("false").withErrorMessage("second");`, "second"],
  ])("is the message of a later 401: %s", async (second, message) => {
    const emu = make({ main: { steps: { one: { node: TWO(second), to: { false: FAILURE } } } } });
    expect(await answered(emu)).toEqual({ ...LOGIN_FAILURE, message });
  });
  it("is lost when a Page's child set it", async () => {
    const emu = make({
      main: {
        steps: {
          p: {
            type: "PageNode",
            node: { nodes: [{ _id: "c", nodeType: "ScriptedDecisionNode" }] },
            to: { false: FAILURE },
          },
        },
      },
      child: { steps: { c: { node: TWO(`action.goTo("false");`), to: { false: FAILURE } } } },
    });
    expect(await answered(emu)).toEqual(LOGIN_FAILURE);
  });
});

describe("a script in a Page or an inner tree", () => {
  const where = (kind: "page" | "inner", source: string) =>
    make({
      main: {
        steps: {
          in:
            kind === "page"
              ? {
                  type: "PageNode",
                  node: { nodes: [{ _id: "c", nodeType: "ScriptedDecisionNode" }] },
                  to: { true: SUCCESS, false: "f" },
                }
              : {
                  type: "InnerTreeEvaluatorNode",
                  node: { tree: "child" },
                  to: { true: SUCCESS, false: "f" },
                },
          f: { node: `callbacksBuilder.textOutputCallback(0, "reached");`, to: { true: SUCCESS } },
        },
      },
      child: { steps: { c: { node: source, to: { true: SUCCESS, false: FAILURE } } } },
    });
  it.each(["page", "inner"] as const)("%s: the global outcome routes", async (kind) => {
    expect(JSON.stringify((await post(where(kind, `outcome = "false";`))).body)).toContain(
      "reached",
    );
  });
  it.each([`outcome = false;`, `1;`])("page without callbacks: %s is a 401", async (source) => {
    const result = await post(where("page", source));
    expect(result.status, JSON.stringify(result.emulation)).toBe(401);
    expect(result.body).toEqual(LOGIN_FAILURE);
  });
  it("page: it routes on submission too", async () => {
    const emu = where("page", `if (callbacks.isEmpty()) { ${TEXT} } else { outcome = "false"; }`);
    expect(JSON.stringify((await post(emu, (await post(emu)).body)).body)).toContain("reached");
  });
  it.each([`outcome = false;`, `outcome = "nope";`, `throw new Error("x");`, `1;`])(
    "inner: %s fails the whole journey",
    async (source) => {
      const result = await post(where("inner", source));
      expect(result.status).toBe(401);
      expect(result.body).toEqual(LOGIN_FAILURE);
    },
  );
  const named = `nodeState.putShared("username", "alice"); action.putSessionProperty("zz", "1");`;
  it("inner: goTo keeps the session property and the global route drops it", async () => {
    expect((await post(where("inner", `${named} action.goTo("true");`))).session?.properties).toEqual(
      { zz: "1" },
    );
    const dropped = await post(where("inner", `${named} outcome = "true";`));
    expect(dropped.status).toBe(200);
    expect(dropped.session).toBeUndefined();
  });
  it("page without callbacks: the same", async () => {
    expect((await post(where("page", `${named} action.goTo("true");`))).session?.properties).toEqual(
      { zz: "1" },
    );
    const dropped = await post(where("page", `${named} outcome = "true";`));
    expect(dropped.status).toBe(200);
    expect(dropped.session).toBeUndefined();
  });
  it("page: a session property put at discovery is on the session", async () => {
    const emu = where(
      "page",
      `if (callbacks.isEmpty()) { ${named} ${TEXT} } else { action.goTo("true"); }`,
    );
    expect((await post(emu, (await post(emu)).body)).session?.properties).toEqual({ zz: "1" });
  });
});

describe("failure URL", () => {
  const URL = "https://app.example.com/failed?code=1";
  const fail = `action.goTo("false");`;
  const run = (set: Step["node"], then: string, type?: string) =>
    post(
      make({
        main: {
          steps: {
            set: { ...(type ? { type } : {}), node: set, to: { outcome: "end" } },
            end: { node: then, to: { true: SUCCESS, false: FAILURE } },
          },
        },
      }),
    );
  const node = (config: Record<string, unknown>, then = fail) =>
    run(config, then, "SetFailureUrlNode");
  it("the node's URL goes out as detail.failureUrl, beside any error message", async () => {
    expect((await node({ failureUrl: URL })).body).toEqual({
      ...LOGIN_FAILURE,
      detail: { failureUrl: URL },
    });
    expect(
      (await node({ failureUrl: "/x" }, `action.goTo("false").withErrorMessage("m");`)).body,
    ).toEqual({
      ...LOGIN_FAILURE,
      message: "m",
      detail: { failureUrl: "/x" },
    });
  });
  it("a script's shared failureUrl does the same and wins over the node's; transient does not", async () => {
    expect(
      (await node({ failureUrl: "/x" }, `nodeState.putShared("failureUrl", "/y"); ${fail}`)).body,
    ).toMatchObject({ detail: { failureUrl: "/y" } });
    expect(
      (await run(`nodeState.putTransient("failureUrl", "/y"); action.goTo("outcome");`, fail)).body,
    ).toEqual(LOGIN_FAILURE);
  });
  it.each([
    ["a throw", `throw new Error("x");`],
    ["an undeclared outcome", `action.goTo("nope");`],
  ])("%s answers without it", async (_name, then) => {
    const result = await node({ failureUrl: URL }, then);
    expect(result).toMatchObject({ status: 401 });
    expect(result.body).toEqual(LOGIN_FAILURE);
  });
  it("no URL and a null one send no detail; a number is 400", async () => {
    expect((await node({})).body).toEqual(LOGIN_FAILURE);
    expect(
      (await node({ failureUrl: URL }, `nodeState.putShared("failureUrl", null); ${fail}`)).body,
    ).toEqual(LOGIN_FAILURE);
    expect(
      await node({ failureUrl: URL }, `nodeState.putShared("failureUrl", 5); ${fail}`),
    ).toMatchObject({
      status: 400,
      body: { code: 400, reason: "Bad Request", message: "Bad Request" },
    });
  });
  it("an empty configured URL is refused, as the tenant refuses it", () => {
    expect(() =>
      make({
        main: { steps: { n: { type: "SetFailureUrlNode", node: { failureUrl: "" }, to: {} } } },
      }),
    ).toThrow("Failure URL is required");
  });
  it("a node with none configured clears an earlier node's", async () => {
    const emu = make({
      main: {
        steps: {
          a: { type: "SetFailureUrlNode", node: { failureUrl: URL }, to: { outcome: "b" } },
          b: { type: "SetFailureUrlNode", node: {}, to: { outcome: FAILURE } },
        },
      },
    });
    expect((await post(emu)).body).toEqual(LOGIN_FAILURE);
  });
  it("an inner tree's URL reaches the outer tree's failure", async () => {
    const emu = make({
      main: {
        steps: {
          in: {
            type: "InnerTreeEvaluatorNode",
            node: { tree: "inner" },
            to: { true: SUCCESS, false: FAILURE },
          },
        },
      },
      inner: {
        steps: {
          set: { type: "SetFailureUrlNode", node: { failureUrl: URL }, to: { outcome: FAILURE } },
        },
      },
    });
    expect((await post(emu)).body).toEqual({ ...LOGIN_FAILURE, detail: { failureUrl: URL } });
  });
});

describe("a shared failureUrl over a round trip", () => {
  it("survives a Page's callbacks", async () => {
    const emu = make({
      main: {
        steps: {
          set: { type: "SetFailureUrlNode", node: { failureUrl: "/x" }, to: { outcome: "p" } },
          p: {
            type: "PageNode",
            node: { nodes: [{ _id: "c", nodeType: "ScriptedDecisionNode" }] },
            to: { true: SUCCESS, false: FAILURE },
          },
        },
      },
      other: {
        steps: {
          c: {
            node: `if (callbacks.isEmpty()) { ${TEXT} } else { action.goTo("false"); }`,
            to: { true: SUCCESS, false: FAILURE },
          },
        },
      },
    });
    expect((await post(emu, (await post(emu)).body)).body).toMatchObject({
      detail: { failureUrl: "/x" },
    });
  });
  it.each(["SetFailureUrlNode", "SetSuccessUrlNode"])("%s with none configured leaves a null key", async (type) => {
    const key = type === "SetFailureUrlNode" ? "failureUrl" : "successUrl";
    const emu = make({
      main: {
        steps: {
          set: { type, node: {}, to: { outcome: "look" } },
          look: {
            node: `var seen = []; var it = nodeState.keys().iterator(); while (it.hasNext()) seen.push(String(it.next()));
              callbacksBuilder.hiddenValueCallback("seen", (seen.indexOf("${key}") >= 0) + " " + nodeState.get("${key}"));`,
            to: { true: SUCCESS },
          },
        },
      },
    });
    expect(JSON.stringify((await post(emu)).body)).toContain("true null");
  });
});

describe("RedirectCallback", () => {
  const redirect = (args: string, more = "") =>
    make({
      main: {
        steps: {
          one: {
            node: `if (callbacks.isEmpty()) { callbacksBuilder.redirectCallback(${args}); ${more} } else { callbacksBuilder.hiddenValueCallback("seen", "again"); }`,
            to: { true: SUCCESS },
          },
        },
      },
    });
  const wire = async (emu: JourneyEmulator) => {
    const body = (await post(emu)).body as { callbacks?: { type: string }[] };
    expect(body.callbacks, JSON.stringify(body)).toBeDefined();
    return body.callbacks;
  };
  const output = (url: string, method: string, tracking: boolean, data?: JsonValue) => [
    { name: "redirectUrl", value: url },
    { name: "redirectMethod", value: method },
    { name: "trackingCookie", value: tracking },
    ...(data === undefined ? [] : [{ name: "redirectData", value: data }]),
  ];
  it.each([
    [`"/a", {}, "GET"`, output("/a", "GET", false, {})],
    [`"/a", { a: "1" }, "POST"`, output("/a", "POST", false, { a: "1" })],
    [`"/a", {}, "GET", true`, output("/a", "GET", true, {})],
    [`"/a", null, "get"`, output("/a", "get", false)],
    [`"/a", {}, "GET", "status", "back"`, output("/a", "GET", false, {})],
    [`"/a", {}, "GET", "status", "back", true`, output("/a", "GET", true, {})],
    [`"/a", {}, "PUT"`, output("/a", "PUT", false, {})],
    [`"/a", {}, null`, output("/a", "", false, {})],
    [`"/a", { a: { b: 1 }, c: [1], d: null }, "GET"`, output("/a", "GET", false, { a: { b: 1 }, c: [1], d: null })],
    [`"/a", {}, "GET", 1, null`, output("/a", "GET", false, {})],
    [`"/a", {}, "GET", null, {}, true`, output("/a", "GET", true, {})],
  ])("redirectCallback(%s) has four outputs at most and no input", async (args, expected) => {
    const [callback] = (await wire(redirect(args))) ?? [];
    expect(callback).toMatchObject({ type: "RedirectCallback", output: expected });
    expect(callback).not.toHaveProperty("input");
  });
  const TRACKING = "tracking cookie argument that is not a boolean";
  const TEXT_ARGS = "URL or method that is not a string";
  const DATA = "data that is not an object or null";
  it.each([
    [`"/a", {}, "GET", "false"`, TRACKING],
    [`"/a", {}, "GET", "s", "b", "true"`, TRACKING],
    [`null, {}, "GET"`, TEXT_ARGS],
    [`"/a", {}, 5`, TEXT_ARGS],
    ...["7", `"x"`, "true", `["x"]`, "undefined"].map((data) => [`"/a", ${data}, "GET"`, DATA]),
  ])(
    "an argument of the wrong type is missing behaviour: %s",
    async (args, what) => {
      const cause = `callbacksBuilder.redirectCallback ${what}`;
      expectEmulationFailure(cause);
      const result = await post(redirect(args));
      expect(result.status).toBe(501);
      expect(JSON.stringify(result.emulation)).toContain(cause);
    },
  );
  it("callbacks has no getRedirectCallbacks", async () => {
    const emu = make({
      main: {
        steps: {
          one: {
            node: `callbacksBuilder.hiddenValueCallback("has", typeof callbacks.getRedirectCallbacks);`,
            to: { true: SUCCESS },
          },
        },
      },
    });
    expect(JSON.stringify((await post(emu)).body)).toContain('"undefined"');
  });
  it.each([
    ["a redirect", `callbacksBuilder.redirectCallback("/a", {}, "GET");`],
    ["a name", `callbacksBuilder.nameCallback("n");`],
    ["a text output", TEXT],
    ["a choice", `callbacksBuilder.choiceCallback("c", ["a", "b"], 0, false);`],
    ["a hidden value", `callbacksBuilder.hiddenValueCallback("h", "v");`],
    ["a text input", `callbacksBuilder.textInputCallback("p");`],
    ["a password", `callbacksBuilder.passwordCallback("p", false);`],
    ["a confirmation", `callbacksBuilder.confirmationCallback("c", 0, ["a", "b"], 0);`],
    ["a password and a choice", `callbacksBuilder.passwordCallback("p", false); callbacksBuilder.choiceCallback("c", ["a", "b"], 0, false);`],
    ["two names", `callbacksBuilder.nameCallback("a"); callbacksBuilder.nameCallback("b");`],
    ["a name and a password", `callbacksBuilder.nameCallback("n"); callbacksBuilder.passwordCallback("p", false);`],
    ["a text output and a redirect", `${TEXT} callbacksBuilder.redirectCallback("/a", {}, "GET");`],
    ["a password in an inner tree", `callbacksBuilder.passwordCallback("p", false);`, true],
    ["a name and a password in an inner tree", `callbacksBuilder.nameCallback("n"); callbacksBuilder.passwordCallback("p", false);`, true],
    ["a redirect and a hidden value", `callbacksBuilder.redirectCallback("/a", {}, "GET"); callbacksBuilder.hiddenValueCallback("h", "v");`],
    ["two hidden values", `callbacksBuilder.hiddenValueCallback("a", "1"); callbacksBuilder.hiddenValueCallback("b", "2");`],
    ["a choice in an inner tree", `callbacksBuilder.choiceCallback("c", ["a", "b"], 0, false);`, true],
    ["three text outputs", `${TEXT} ${TEXT} ${TEXT}`],
    ["three text outputs in an inner tree", `${TEXT} ${TEXT} ${TEXT}`, true, "assumed"],
    ["four text outputs", `${TEXT} ${TEXT} ${TEXT} ${TEXT}`, false, "assumed"],
  ] as const)("after %s, the pass on an authId alone is a first pass", async (_name, queue, inner: boolean = false, kind: string = "measured") => {
    const emu = make({
      ...(inner
        ? {
            main: {
              steps: {
                in: { type: "InnerTreeEvaluatorNode", node: { tree: "inner" }, to: { true: SUCCESS, false: FAILURE } },
              },
            },
          }
        : {}),
      [inner ? "inner" : "main"]: {
        steps: {
          one: {
            node: `if (nodeState.get("s") === null) { nodeState.putShared("s", "1"); nodeState.putTransient("t", "1"); ${queue} }
              else callbacksBuilder.hiddenValueCallback("seen", callbacks.isEmpty() + " " + nodeState.get("s") + " " + nodeState.get("t"));`,
            to: { true: SUCCESS },
          },
        },
      },
    });
    const { authId } = (await post(emu)).body as { authId: string };
    const again = await post(emu, { authId });
    expect(JSON.stringify(again.body)).toContain("true 1 null");
    const said = again.provenance.filter((entry) => entry.behavior.startsWith("an authId sent back"));
    expect(said.map((entry) => entry.kind)).toEqual([kind]);
  });
  it("a Page starts over on an authId alone, its collector included", async () => {
    const emu = make({
      main: {
        steps: {
          p: {
            type: "PageNode",
            node: { nodes: [{ _id: "u", nodeType: "UsernameCollectorNode" }, { _id: "c", nodeType: "ScriptedDecisionNode" }] },
            to: { true: SUCCESS },
          },
        },
      },
      children: {
        steps: {
          u: { type: "UsernameCollectorNode", node: {}, to: { outcome: SUCCESS } },
          c: {
            node: `if (nodeState.get("s") === null) { nodeState.putShared("s", "1"); nodeState.putTransient("t", "1"); callbacksBuilder.nameCallback("n"); }
              else callbacksBuilder.hiddenValueCallback("seen", callbacks.isEmpty() + " " + nodeState.get("s") + " " + nodeState.get("t"));`,
            to: { true: SUCCESS },
          },
        },
      },
    });
    const first = (await post(emu)).body as { authId: string };
    const again = await post(emu, { authId: first.authId });
    const sent = (again.body as { callbacks: { type: string }[] }).callbacks;
    expect(sent.map((one) => one.type)).toEqual(["NameCallback", "HiddenValueCallback"]);
    expect(JSON.stringify(sent)).toContain("true 1 null");
  });
  it.each([
    ["in a Page", true, ["UsernameCollectorNode", "PasswordCollectorNode"], ["alice", ""]],
    ["on its own", false, ["UsernameCollectorNode"], [""]],
    ["without validation", false, ["ValidatedUsernameNode"], undefined],
    ["for a password without validation", false, ["ValidatedPasswordNode"], undefined],
    ["in a Page without validation", true, ["ValidatedUsernameNode", "ValidatedPasswordNode"], undefined],
    ["for a weak password", false, ["ValidatedPasswordNode"], ["a"]],
  ] as const)("a collector %s is blank again on an authId alone, after a rejected answer too", async (_name, page, types, answers) => {
    const ids = types.map((_, index) => `u${index}`);
    const collectors = Object.fromEntries(types.map((type, index) => [ids[index]!, {
      type,
      node: type === "ValidatedUsernameNode" ? { usernameAttribute: "userName", validateInput: false }
        : type === "ValidatedPasswordNode" ? { passwordAttribute: "password", validateInput: answers !== undefined } : {},
      to: { outcome: SUCCESS },
    }]));
    const emu = make(page
      ? {
          main: { steps: { p: { type: "PageNode", node: { nodes: types.map((nodeType, index) => ({ _id: ids[index]!, nodeType })) }, to: { outcome: SUCCESS } } } },
          children: { steps: collectors },
        }
      : { main: { steps: collectors } }, { passwordPolicy: { minLength: 8, characterSets: [], minCharacterSets: 0 } });
    type Wire = { authId: string; callbacks: { input: { value: string }[] }[] };
    const shown = (await post(emu)).body as Wire;
    let last = shown;
    if (answers) {
      const filled = structuredClone(shown);
      filled.callbacks.forEach((callback, index) => { callback.input[0]!.value = answers[index]!; });
      const rejected = await post(emu, filled as never);
      expect(rejected.status).toBe(200);
      if (page) {
        expect(JSON.stringify(rejected.body)).toContain("alice");
        expect(rejected.provenance.filter((entry) => entry.kind === "assumed" && /re-sen[dt]|echo/.test(entry.behavior))).toEqual([]);
      }
      last = rejected.body as Wire;
    }
    const again = await post(emu, { authId: last.authId });
    const values = (body: unknown) => (body as Wire).callbacks.map((callback) => callback.input.map((one) => one.value));
    expect(values(again.body)).toEqual(values(shown));
    const failed = (body: unknown) => JSON.stringify(body).match(/"failedPolicies","value":\[[^\]]*\]/g);
    expect(failed(again.body)).toEqual(failed(shown));
    if (types.length === 1 && answers?.[0] === "a") expect(failed(last)).not.toEqual(failed(shown));
    const said = again.provenance.filter((entry) => entry.behavior.startsWith("an authId sent back"));
    expect(said.map((entry) => entry.kind)).toEqual(["measured"]);
  });
  it("an error message of the first pass is still there on an authId alone", async () => {
    const emu = make({ main: { steps: { one: {
      node: `if (nodeState.get("s") === null) { nodeState.putShared("s", "1"); ${TEXT} action.withErrorMessage("first"); } else action.goTo("false");`,
      to: { true: SUCCESS, false: FAILURE },
    } } } });
    const { authId } = (await post(emu)).body as { authId: string };
    expect(await post(emu, { authId })).toMatchObject({ status: 401, body: { message: "first" } });
  });
  it("with two callbacks out, the authId alone does the same", async () => {
    const emu = make({
      main: {
        steps: {
          one: {
            node: `if (nodeState.get("s") === null) { nodeState.putShared("s", "1"); nodeState.putTransient("t", "1");
              callbacksBuilder.redirectCallback("/a", {}, "GET"); callbacksBuilder.nameCallback("n"); }
              else callbacksBuilder.hiddenValueCallback("seen", callbacks.isEmpty() + " " + nodeState.get("s") + " " + nodeState.get("t"));`,
            to: { true: SUCCESS },
          },
        },
      },
    });
    const { authId } = (await post(emu)).body as { authId: string };
    expect(JSON.stringify((await post(emu, { authId })).body)).toContain("true 1 null");
  });
  it("still counts towards the next callback's IDToken number", async () => {
    const callbacks = await wire(
      redirect(`"/a", {}, "GET"`, `callbacksBuilder.hiddenValueCallback("h", "v");`),
    );
    expect(callbacks?.[1]).toMatchObject({ input: [{ name: "IDToken2" }] });
  });
  it("resumes when the callbacks come back; the authId alone sends the redirect again", async () => {
    const emu = redirect(`"/a", {}, "GET"`);
    const first = (await post(emu)).body as { authId: string };
    expect(JSON.stringify((await post(emu, first as JsonValue)).body)).toContain(
      "HiddenValueCallback",
    );
    expect(JSON.stringify((await post(emu, { authId: first.authId })).body)).toContain(
      "RedirectCallback",
    );
  });
  it("from a Page child is missing behaviour", async () => {
    const cause = "RedirectCallback from a PageNode child";
    expectEmulationFailure(cause);
    const emu = make({
      main: {
        steps: {
          p: {
            type: "PageNode",
            node: { nodes: [{ _id: "c", nodeType: "ScriptedDecisionNode" }] },
            to: { true: SUCCESS },
          },
        },
      },
      other: {
        steps: {
          c: { node: `callbacksBuilder.redirectCallback("/a", {}, "GET");`, to: { true: SUCCESS } },
        },
      },
    });
    expect(await post(emu)).toMatchObject({ status: 501, emulation: { missing: [cause] } });
  });
});

describe("mustRun and an existing session", () => {
  const report = `callbacksBuilder.hiddenValueCallback("ran", "mustRun=" + journey.mustRun());`;
  const trees = (flags: Partial<TreeDocument>): Trees => ({
    main: { steps: { one: { node: report, to: { true: SUCCESS } } }, flags },
  });
  const options: JourneyOptions = {
    cookieName: "sid",
    sessions: {
      same: { Service: "main", UserToken: "alice", UserId: "id-1" },
      other: { Service: "elsewhere", UserToken: "alice", UserId: "id-1" },
      unnamed: { UserId: "a", UserToken: "b" },
    },
  };
  const RAN = (flag: boolean) => `mustRun=${flag}`;
  it.each([
    ["no session, mustRun", { mustRun: true }, undefined, {}, RAN(true)],
    ["no session, not mustRun", { mustRun: false }, undefined, {}, RAN(false)],
    ["another journey's session", { mustRun: false }, "other", {}, RAN(false)],
    ["a session with no Service", {}, "unnamed", {}, RAN(false)],
    ["its own session, mustRun", { mustRun: true }, "same", {}, RAN(true)],
    ["its own session, ForceAuth=true", {}, "same", { ForceAuth: "true" }, RAN(false)],
  ] as const)("%s: the journey runs", async (_name, flags, sid, query, expected) => {
    const result = await post(
      make(trees(flags), options),
      {},
      { query, ...(sid ? { cookies: { sid } } : {}) },
    );
    expect(JSON.stringify(result.body)).toContain(expected);
  });
  it("its own session without mustRun: 200 with an empty tokenId, and nothing runs", async () => {
    expect(
      await post(make(trees({ mustRun: false }), options), {}, { cookies: { sid: "same" } }),
    ).toMatchObject({
      status: 200,
      body: { tokenId: "", successUrl: "/enduser/?realm=/alpha", realm: "/alpha" },
    });
  });
  const SEEN: Trees = {
    main: {
      steps: {
        one: {
          node: `callbacksBuilder.hiddenValueCallback("seen", typeof existingSession === "undefined" ? "none" :
            existingSession.get("zz") + " " + cookieName + " " + requestCookies.get(cookieName));`,
          to: { true: SUCCESS },
        },
      },
    },
  };
  const two: JourneyOptions = {
    cookieName: "sid",
    sessions: { a: { Service: "x", UserToken: "a", zz: "A" }, b: { Service: "x", UserToken: "b", zz: "B" } },
  };
  it.each([
    ["a", "a", "A sid a", "A sid a"],
    ["a", undefined, "A sid a", "none"],
    ["a", "b", "A sid a", "B sid b"],
    [undefined, "a", "none", "A sid a"],
  ])("session %s then %s: each request's own cookie decides", async (first, then, one, next) => {
    const emu = make(SEEN, two);
    const sent = await post(emu, {}, first ? { cookies: { sid: first } } : {});
    expect(JSON.stringify(sent.body)).toContain(`"${one}"`);
    const again = await post(emu, sent.body, then ? { cookies: { sid: then } } : {});
    expect(JSON.stringify(again.body)).toContain(`"${next}"`);
  });
  it("its own session first presented on an answer ends the journey like a first request", async () => {
    const emu = make(trees({}), options);
    const first = await post(emu);
    expect(await post(emu, first.body, { cookies: { sid: "same" } })).toMatchObject({
      status: 200,
      body: { tokenId: "" },
    });
  });
  it("ForceAuth=true on the first request holds for the answer and mints a new token, over HTTP too", async () => {
    const emu = make(
      {
        main: {
          steps: {
            one: {
              node: `if (callbacks.isEmpty()) { ${TEXT} } else { nodeState.putShared("username", "alice"); action.goTo("true"); }`,
              to: { true: SUCCESS },
            },
          },
        },
      },
      options,
    );
    const send = async (query: string, body: string) =>
      JSON.parse(
        (
          await journeyHttp(emu)({
            method: "POST",
            url: `https://tenant.example.com/am/json/realms/root/realms/alpha/authenticate?authIndexType=service&authIndexValue=main${query}`,
            headerLines: [["Cookie", "sid=same"]],
            body,
          })
        ).body,
      ) as { tokenId?: string; authId?: string };
    const first = await send("&ForceAuth=true", "{}");
    expect(first.authId).toBeDefined();
    expect((await send("", JSON.stringify(first))).tokenId).toMatch(/.{10}/);
  });
  const LOGIN: Trees = {
    main: {
      steps: {
        one: {
          node: `if (callbacks.isEmpty()) { ${TEXT} } else { nodeState.putShared("username", "alice"); action.goTo("true"); }`,
          to: { true: SUCCESS },
        },
      },
    },
  };
  // Doc 25, "Existing session and mustRun": what each request carries, and whether the answer runs.
  it.each([
    ["same", "true", "same", undefined, true],
    ["same", "TRUE", "same", undefined, true],
    ["same", "true", "same", "true", true],
    ["same", "true", "same", "false", false],
    ["same", "true", undefined, undefined, true],
    [undefined, "true", "same", undefined, false],
    [undefined, "true", "same", "true", true],
    ["other", "true", "same", undefined, true],
    [undefined, undefined, "same", "true", true],
    [undefined, undefined, "same", "false", false],
    ["other", undefined, "same", undefined, false],
  ])("%s ForceAuth=%s, answered with %s ForceAuth=%s: runs %s", async (one, force, two_, then, runs) => {
    const emu = make(LOGIN, options);
    const send = (body: JsonValue, sid?: string, value?: string) =>
      post(emu, body, {
        ...(sid ? { cookies: { sid } } : {}),
        ...(value === undefined ? {} : { query: { ForceAuth: value } }),
      });
    const done = await send((await send({}, one, force)).body, two_, then);
    expect(done.status, JSON.stringify(done.emulation)).toBe(200);
    const { tokenId } = done.body as { tokenId: string };
    expect(tokenId !== "").toBe(runs);
  });
  it.each(["false", "", "1", "yes", " true"])("ForceAuth=%j on a first request does not force", async (value) => {
    const emu = make(LOGIN, options);
    const sent = await post(emu, {}, { cookies: { sid: "same" }, query: { ForceAuth: value } });
    expect(sent.body).toMatchObject({ tokenId: "" });
  });
  it("another ForceAuth value on the answer to a forced journey is missing behaviour", async () => {
    const cause = "ForceAuth value on an answer to a forced journey: 1";
    expectEmulationFailure(cause);
    const emu = make(LOGIN, options);
    const cookies = { sid: "same" };
    const first = await post(emu, {}, { cookies, query: { ForceAuth: "true" } });
    expect(await post(emu, first.body, { cookies, query: { ForceAuth: "1" } })).toMatchObject({
      status: 501,
      emulation: { missing: [cause] },
    });
  });
  it("the empty-token answer reads no callbacks and leaves the authId good", async () => {
    const emu = make(LOGIN, options);
    const first = (await post(emu)).body as { authId: string };
    for (const callbacks of ["bad", []])
      expect(
        (await post(emu, { authId: first.authId, callbacks }, { cookies: { sid: "same" } })).body,
      ).toMatchObject({ tokenId: "" });
    expect((await post(emu, first as JsonValue)).body).toMatchObject({
      tokenId: expect.stringMatching(/.{10}/),
    });
  });
  it("a Page and a script in an inner tree answer a malformed submission the same way", async () => {
    const child = { steps: LOGIN.main!.steps };
    const page = { nodes: [{ _id: "one", nodeType: "ScriptedDecisionNode" }] };
    for (const outer of [
      { type: "PageNode", node: page, to: { true: SUCCESS } },
      { type: "InnerTreeEvaluatorNode", node: { tree: "child" }, to: { true: SUCCESS } },
    ]) {
      const forest = { main: { steps: { outer } }, child };
      const emu = make(forest, options);
      const { authId } = (await post(emu)).body as { authId: string };
      expect(
        (await post(emu, { authId, callbacks: "bad" }, { cookies: { sid: "same" } })).body,
      ).toMatchObject({ tokenId: "" });
    }
  });
  it("an answer that logged in can be sent again, and mints another token", async () => {
    const emu = make(LOGIN, options);
    const first = (await post(emu)).body;
    const tokens = [];
    for (const from of [emu, emu, emu.fork()])
      tokens.push(((await post(from, first)).body as { tokenId: string }).tokenId);
    expect(new Set(tokens).size).toBe(3);
    expect(tokens).not.toContain("");
  });
  it.each(["/alpha:main|first", "/alpha:second|main", "/alpha:third|main|first"])(
    "a session several journeys made stops each: %s",
    async (Service) => {
      const emu = make(LOGIN, { cookieName: "sid", sessions: { s: { Service } } });
      expect((await post(emu, {}, { cookies: { sid: "s" } })).body).toMatchObject({ tokenId: "" });
    },
  );
  const ALICE = { Service: "x", UserToken: "alice", UserId: "id-1", zz: "1" };
  const login = (user: string) =>
    make(
      {
        main: {
          steps: { one: { node: `nodeState.putShared("username", "${user}"); action.goTo("true");`, to: { true: SUCCESS } } },
        },
        look: {
          steps: { two: { node: `callbacksBuilder.hiddenValueCallback("seen", typeof existingSession);`, to: { true: SUCCESS } } },
        },
      },
      { cookieName: "sid", sessions: { s: ALICE } },
    );
  it.each(["alice", "id-1"])("success as the session's user (%s) ends that session", async (user) => {
    const emu = login(user);
    const seen = async (from: JourneyEmulator) =>
      JSON.stringify((await post(from, {}, { tree: "look", cookies: { sid: "s" } })).body);
    const untouched = emu.fork();
    expect(await seen(emu)).toContain('"object"');
    expect((await post(emu, {}, { cookies: { sid: "s" } })).status).toBe(200);
    expect(await seen(emu)).toContain('"undefined"');
    expect(await seen(emu.fork())).toContain('"undefined"');
    expect(await seen(untouched)).toContain('"object"');
  });
  it("success as another user is a 401 and leaves the session", async () => {
    const emu = login("bob");
    const result = await post(emu, {}, { cookies: { sid: "s" } });
    expect(result.status, JSON.stringify(result.emulation)).toBe(401);
    expect(result.body).toEqual(LOGIN_FAILURE);
    expect(
      JSON.stringify((await post(emu, {}, { tree: "look", cookies: { sid: "s" } })).body),
    ).toContain('"object"');
  });
  // Doc 25, group `edges`: only `username` decides, and one never set leaves the session's user.
  it.each([
    ["nobody", "", 200],
    ["a blank username", `nodeState.putShared("username", "");`, 500],
    ["a null username", `nodeState.putShared("username", null);`, 500],
    ["a space as username", `nodeState.putShared("username", " ");`, 500],
    ["another _id only", `nodeState.putShared("_id", "id-2");`, 200],
    ["the session's username and another _id", `nodeState.putShared("username", "ALICE"); nodeState.putShared("_id", "id-2");`, 200],
    ["another username and the session's _id", `nodeState.putShared("username", "bob"); nodeState.putShared("_id", "id-1");`, 401],
  ])("success under a session naming %s", async (_name, put, status) => {
    const emu = make(
      { main: { steps: { one: { node: `${put} action.goTo("true");`, to: { true: SUCCESS } } } } },
      { cookieName: "sid", sessions: { s: ALICE } },
    );
    const result = await post(emu, {}, { cookies: { sid: "s" } });
    expect(result.status, JSON.stringify(result.emulation)).toBe(status);
    // Only a success ends the session.
    const again = await post(emu, {}, { cookies: { sid: "s" } });
    expect(again.status).toBe(status === 200 ? (_name.includes("username") ? 200 : 500) : status);
  });
  // Doc 25, "The session's user in shared state": what each request carries, and who logs in.
  const WHO: Trees = {
    main: {
      steps: {
        one: {
          node: `var n = nodeState.get("n");
            if (n !== null && String(n) === "2") { action.goTo("true"); }
            else { nodeState.putShared("n", n === null ? 1 : 2);
              callbacksBuilder.hiddenValueCallback("u", nodeState.get("username") + ""); }`,
          to: { true: SUCCESS },
        },
      },
    },
  };
  const people: JourneyOptions = {
    cookieName: "sid",
    sessions: { a: { ...ALICE }, b: { Service: "x", UserToken: "bob", UserId: "id-2" } },
  };
  it.each([
    [[undefined, "a", undefined], ["null", "alice"], 200],
    [[undefined, "a", "b"], ["null", "alice"], 401],
    [["a", undefined, "b"], ["alice", "alice"], 401],
    [["a", "b", undefined], ["alice", "alice"], 200],
    [["a", "b", "a"], ["alice", "alice"], 200],
    [["a", undefined, undefined], ["alice", "alice"], 200],
    [[undefined, undefined, undefined], ["null", "null"], 500],
  ])("sessions %j: a script reads %j and success is %s", async (sids, reads, status) => {
    const emu = make(WHO, people);
    let body: JsonValue = {};
    const seen: unknown[] = [];
    let last = 0;
    for (const sid of sids) {
      const result = await post(emu, body, sid ? { cookies: { sid } } : {});
      body = result.body as JsonValue;
      last = result.status;
      const sent = (body as { callbacks?: { output: { name: string; value: string }[] }[] } | undefined)?.callbacks;
      if (sent) seen.push(sent[0]?.output.find((one) => one.name === "value")?.value);
    }
    expect(seen).toEqual(reads);
    expect(last).toBe(status);
  });
  it.each([
    ["blank", `nodeState.putShared("username", "");`, "[]"],
    ["null", `nodeState.putShared("username", null);`, "[null]"],
    ["another user", `nodeState.putShared("username", "bob");`, "[bob]"],
    ["removed", `nodeState.remove("username");`, "[alice]"],
    ["in transient state", `nodeState.putTransient("username", "bob");`, "[alice]"],
  ])("a username the first pass left %s, as the answer finds it", async (_name, leave, found) => {
    const emu = make(
      {
        main: {
          steps: {
            one: {
              node: `if (callbacks.isEmpty()) { ${leave} ${TEXT} }
                else callbacksBuilder.hiddenValueCallback("u", "[" + nodeState.get("username") + "]");`,
              to: { true: SUCCESS },
            },
          },
        },
      },
      people,
    );
    const cookies = { cookies: { sid: "a" } };
    const answer = await post(emu, (await post(emu, {}, cookies)).body, cookies);
    expect(JSON.stringify(answer.body)).toContain(JSON.stringify(found));
  });
  it("an answer that relied on the session for its user logs in again after ending it", async () => {
    const emu = make(
      { main: { steps: { one: { node: `if (callbacks.isEmpty()) { ${TEXT} } else { action.goTo("true"); }`, to: { true: SUCCESS } } } } },
      people,
    );
    const cookies = { cookies: { sid: "a" } };
    const first = (await post(emu, {}, cookies)).body;
    const tokens = [];
    for (const extra of [cookies, cookies, {}])
      tokens.push(((await post(emu, first, extra)).body as { tokenId: string }).tokenId);
    expect(new Set(tokens).size).toBe(3);
    expect(tokens).not.toContain("");
  });
  it("an answer that alone carried the session cannot log in again once it ended", async () => {
    const emu = make(
      { main: { steps: { one: { node: `if (callbacks.isEmpty()) { ${TEXT} } else { action.goTo("true"); }`, to: { true: SUCCESS } } } } },
      { ...people, sessions: { ...people.sessions, a2: { ...ALICE } } },
    );
    const first = (await post(emu)).body as JsonValue;
    const got = [];
    for (const sid of ["a", "a", undefined, "a2"])
      got.push((await post(emu, first, sid ? { cookies: { sid } } : {})).status);
    expect(got).toEqual([200, 500, 500, 200]);
  });
  it.each([
    ["no UserToken", { Service: "x", UserId: "id-1" }, "", "shared username under a session: the sessions fixture needs UserToken"],
    ["a username removed", ALICE, `nodeState.remove("username");`, "success under a session after a script removed the shared username"],
  ])("%s is missing behaviour", async (_name, session, put, cause) => {
    expectEmulationFailure(cause);
    const emu = make(
      { main: { steps: { one: { node: `${put} action.goTo("true");`, to: { true: SUCCESS } } } } },
      { cookieName: "sid", sessions: { s: session } },
    );
    expect(await post(emu, {}, { cookies: { sid: "s" } })).toMatchObject({
      status: 501,
      emulation: { missing: [cause] },
    });
  });
  it.each([
    ["only a UserToken", { Service: "x", UserToken: "bob" }],
    ["the _id in both", { Service: "x", UserToken: "id-2", UserId: "id-2" }],
  ])("a fixture with %s cannot refuse or accept alice", async (_name, session) => {
    const cause = "whose session it is: the sessions fixture needs both UserToken and UserId, or the user must be in the IDM records";
    expectEmulationFailure(cause);
    const emu = make(LOGIN, { cookieName: "sid", sessions: { s: session } });
    const cookies = { cookies: { sid: "s" } };
    expect(await post(emu, (await post(emu, {}, cookies)).body, cookies)).toMatchObject({
      status: 501,
      emulation: { missing: [cause] },
    });
  });
  it("two journeys racing under one session: the second to finish is missing behaviour", async () => {
    const cause = "a session that another journey replaced while this one was running";
    expectEmulationFailure(cause);
    const emu = login("alice");
    const both = await Promise.all([1, 2].map(() => post(emu, {}, { cookies: { sid: "s" } })));
    expect(both.map((one) => one.status).sort()).toEqual([200, 501]);
    expect(both.find((one) => one.status === 501)).toMatchObject({ emulation: { missing: [cause] } });
  });
  it.each([
    ["the session's own value", `action.putSessionProperty("zz", "1");`, { zz: "1" }],
    ["another value", `action.putSessionProperty("zz", "2");`, { zz: "2" }],
    ["nothing", "", undefined],
  ])("a script that writes %s, answered without the session", async (_name, write, expected) => {
    const emu = make(
      {
        main: {
          steps: {
            one: {
              node: `if (callbacks.isEmpty()) { ${write} ${TEXT} } else { nodeState.putShared("username", "alice"); action.goTo("true"); }`,
              to: { true: SUCCESS },
            },
          },
        },
      },
      { cookieName: "sid", sessions: { s: ALICE } },
    );
    const done = await post(emu, (await post(emu, {}, { cookies: { sid: "s" } })).body);
    expect(done.status).toBe(200);
    expect(done.session?.properties).toEqual(expected);
  });
  it("journey.mustRun() in an inner tree is the inner tree's flag", async () => {
    const run = async (outer: boolean, inner: boolean) =>
      JSON.stringify(
        (
          await post(
            make({
              main: {
                steps: {
                  in: {
                    type: "InnerTreeEvaluatorNode",
                    node: { tree: "inner" },
                    to: { true: SUCCESS, false: FAILURE },
                  },
                },
                flags: { mustRun: outer },
              },
              inner: {
                steps: { one: { node: report, to: { true: SUCCESS } } },
                flags: { mustRun: inner },
              },
            }),
          )
        ).body,
      );
    expect(await run(true, false)).toContain(RAN(false));
    expect(await run(false, true)).toContain(RAN(true));
  });
  it("staticNodes, the editor's layout, is ignored", async () => {
    const layout = { staticNodes: { startNode: { x: 50, y: 25 }, [SUCCESS]: { x: 1, y: 2 } } };
    expect(await post(make(trees(layout)))).toMatchObject({ status: 200 });
  });
});
