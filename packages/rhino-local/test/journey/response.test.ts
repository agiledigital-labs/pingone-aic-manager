/**
 * How a scripted decision routes and what the authenticate response carries besides callbacks:
 * the global `outcome`, withHeader / withStage / withDescription, the failure URL, the redirect
 * callback, and a request that already has a session (docs/api/25-journey-runtime.md, measured
 * 2026-12-24 with scripts/experiment-journey-outcome-response.sh).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RhinoRunner } from "../../src/runner.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, type JourneyOptions } from "../../src/journey/index.ts";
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
            one: { node: source, to: { true: "t", false: "f" } },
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
    ["nothing for an empty string or null", `${TEXT} action.withHeader("").withStage(null);`, {}],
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
  it("an inner tree's URL reaches the outer tree's failure", async () => {
    const emu = make({
      main: {
        steps: {
          in: {
            type: "InnerTreeEvaluatorNode",
            node: { tree: "inner" },
            to: { true: FAILURE, false: SUCCESS },
          },
        },
      },
      inner: {
        steps: {
          set: { type: "SetFailureUrlNode", node: { failureUrl: URL }, to: { outcome: SUCCESS } },
        },
      },
    });
    expect((await post(emu)).body).toEqual({ ...LOGIN_FAILURE, detail: { failureUrl: URL } });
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
  ])("redirectCallback(%s) has four outputs at most and no input", async (args, expected) => {
    const [callback] = (await wire(redirect(args))) ?? [];
    expect(callback).toMatchObject({ type: "RedirectCallback", output: expected });
    expect(callback).not.toHaveProperty("input");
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
      same: { Service: "main" },
      other: { Service: "elsewhere" },
      unnamed: { UserId: "a" },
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
  it("any other ForceAuth value is missing behaviour", async () => {
    const cause = "ForceAuth value with an existing session: false";
    expectEmulationFailure(cause);
    expect(
      await post(
        make(trees({}), options),
        {},
        { cookies: { sid: "same" }, query: { ForceAuth: "false" } },
      ),
    ).toMatchObject({ status: 501, emulation: { missing: [cause] } });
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
