// What a script throws, as the script that called it reads it: docs/api/24-idm-script-runtime.md
// (What a script throws, 2026-12-30). Every expectation is a reading from the tenant unless its test says
// otherwise, with the
// source hash recomputed for the script the test runs.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectHarnessFault } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { Evidence } from "../../src/idm/provenance.ts";
import { idmCall } from "../../src/journey/shared.ts";
import { RhinoRunner } from "../../src/runner.ts";

const CREST = "org.forgerock.json.resource.";
const THROWN = "org.forgerock.openidm.script.ScriptThrownException";
const JS = "org.mozilla.javascript.JavaScriptException";
const ENDPOINT = "org.forgerock.openidm.customendpoint";
const js = (source: string) => ({ type: "text/javascript", source }) as never;
/** The name AIC compiles a script under. */
const named = (source: string, script: string) => `${createHash("sha1").update(`${source}text/javascript`).digest("hex")}:${script}`;
/** The two exceptions behind a thrown value: `message` is it as text, `value` as the wrapper prints it. */
const chain = (source: string, script: string, message: string, value: string) =>
  [`${THROWN}: ${message}${value && ` ${value}`}`, `${JS}: ${message} (${named(source, script)}#1)`];

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); });
afterAll(() => runner.close());

type Seen = { class: string; code: number; message: string; detail: string; causes: string[] };
const READ = `function read(e) {
  var j = e.javaException, causes = [];
  for (var c = j.getCause(); c !== null; c = c.getCause()) causes.push(String(c));
  return { "class": String(j.getClass().getName()).replace("${CREST}", ""), code: Number(j.getCode()), message: String(j.getMessage()), detail: String(j.getDetail()), causes: causes };
}`;

async function caught(emu: IdmEmulator, call: string, read = "read(e)"): Promise<unknown> {
  const response = await runner.eval({ engine: "idm", source: `${READ} var r = "no throw"; try { r = ${call}; } catch (e) { r = ${read}; } r;` }, { onCall: emu.onCall });
  expect(response.error).toBeNull();
  return response.value;
}

const DEEP = `function deep(k, f) { try { f(); } catch (e) { if (k) throw e; throw e.javaException; } }`;
const one = (hooks: Record<string, unknown> = {}, properties: Record<string, unknown> = {}) => ({ name: "one", schema: { properties: { a: { type: "string" }, ...properties } }, ...hooks });
const emulator = (type: object, endpoint = "null") =>
  new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type] }, endpoints: { x: { type: "text/javascript", source: endpoint } } } as never), runner);

const VERBS: [string, string][] = [
  ["action", "openidm.action('endpoint/x', 'go', {})"],
  ["create", "openidm.create('endpoint/x', null, {})"],
  ["read", "openidm.read('endpoint/x')"],
  ["query", "openidm.query('endpoint/x', { _queryFilter: 'true' })"],
  ["update", "openidm.update('endpoint/x', null, {})"],
  ["patch", "openidm.patch('endpoint/x', null, [])"],
  ["delete", "openidm['delete']('endpoint/x', null)"],
];
/** What a caller reads of each throw: the exception's class, code and message, then its two causes' text. */
const THROWS: [string, string, number, { endpoint: string; hook: string }, string, string][] = [
  ["{ code: 500, message: 'Internal Service Error' }", "InternalServerErrorException", 500, { endpoint: "Internal Service Error", hook: "Internal Service Error" }, "[object Object]", "{code=500, message=Internal Service Error}"],
  ["{ code: 400, message: 'm' }", "BadRequestException", 400, { endpoint: "m", hook: "m" }, "[object Object]", "{code=400, message=m}"],
  ["{ code: 403, message: 'm' }", "ForbiddenException", 403, { endpoint: "m", hook: "m" }, "[object Object]", "{code=403, message=m}"],
  ["{ code: 400 }", "BadRequestException", 400, { endpoint: "[object Object]", hook: "Internal Server Error" }, "[object Object]", "{code=400}"],
  ["{ message: 'm' }", "InternalServerErrorException", 500, { endpoint: "[object Object]", hook: "Internal Server Error" }, "[object Object]", "{message=m}"],
  ["'text'", "InternalServerErrorException", 500, { endpoint: "text", hook: "Internal Server Error" }, "text", "text"],
  ["7", "InternalServerErrorException", 500, { endpoint: "7", hook: "Internal Server Error" }, "7", "7"],
  ["[1, 'a']", "InternalServerErrorException", 500, { endpoint: "1,a", hook: "Internal Server Error" }, "1,a", "[1, a]"],
  ["new Error('oops')", "InternalServerErrorException", 500, { endpoint: "Error: oops", hook: "Internal Server Error" }, "Error: oops", "{}"],
  ["null", "InternalServerErrorException", 500, { endpoint: "null", hook: "Internal Server Error" }, "null", ""],
];

describe("an endpoint's throw, to the script that called it", () => {
  it.each(VERBS)("keeps its causes through %s", async (_verb, call) => {
    const source = "throw { code: 500, message: 'Internal Service Error' };";
    expect(await caught(emulator(one(), source), call)).toEqual({
      class: "InternalServerErrorException", code: 500, message: "Internal Service Error", detail: "{  }",
      causes: chain(source, ENDPOINT, "[object Object]", "{code=500, message=Internal Service Error}"),
    } satisfies Seen);
  });

  it.each(THROWS)("throw %s", async (value, name, code, message, text, printed) => {
    const source = `throw ${value};`;
    expect(await caught(emulator(one(), source), VERBS[0]![1])).toEqual({
      class: name, code, message: message.endpoint, detail: "{  }", causes: chain(source, ENDPOINT, text, printed),
    } satisfies Seen);
  });

  it("answers the reads the client asked for on each cause", async () => {
    const source = "throw { code: 404, message: 'm' };";
    const at = `[object Object] (${named(source, ENDPOINT)}#1)`;
    expect(await caught(emulator(one(), source), VERBS[0]![1], `(function (c) { var d = c.getCause(), n = function (x) { return String(x.getClass().getName()); }; return [
      n(c), String(c.getClass().getSuperclass().getName()), String(c.getMessage()), String(c.message), n(d), String(d.getClass().getSuperclass().getName()), String(d.getMessage()), d.getCause(), "getValue" in c, typeof c.getCode]; })(e.javaException.getCause())`))
      .toEqual([THROWN, "javax.script.ScriptException", "[object Object]", "[object Object]", JS, "org.mozilla.javascript.RhinoException", at, null, true, "undefined"]);
  });

  it("gives null for a read of an endpoint that throws a 404", async () => {
    expect(await caught(emulator(one(), "throw { code: 404, message: 'm' };"), VERBS[2]![1])).toBeNull();
  });

  it("carries a thrown detail in getDetail() and the printed value, and nowhere else", async () => {
    const source = "throw { code: 500, message: 'm', detail: { a: 1, b: 'x' } };";
    expect(await caught(emulator(one(), source), VERBS[0]![1])).toEqual({
      class: "InternalServerErrorException", code: 500, message: "m", detail: '{ "a": 1, "b": "x" }', causes: chain(source, ENDPOINT, "[object Object]", "{code=500, detail={a=1, b=x}, message=m}"),
    } satisfies Seen);
  });

  it("prints a value in the order AIC holds it", async () => {
    const source = "throw { code: 500, message: 'm', b: 1.5, a: 1, t: true, n: null, u: undefined, big: 12345678901, l: [1, 'x', { z: 2 }], o: { g: 1, h: 'i' } };";
    expect(await caught(emulator(one(), source), VERBS[0]![1], "String(e.javaException.getCause())"))
      .toBe(`${THROWN}: [object Object] {a=1, big=12345678901, b=1.5, code=500, t=true, u=null, message=m, l=[1, x, {z=2}], n=null, o={g=1, h=i}}`);
  });

  it.each([
    [200, "UncategorizedException", "ResourceException", false], [400, "BadRequestException", "ResourceException", false], [401, "PermanentException", "ResourceException", false],
    [403, "ForbiddenException", "ResourceException", false], [404, "NotFoundException", "ResourceException", false], [405, "PermanentException", "ResourceException", false],
    [409, "ConflictException", "ResourceException", false], [410, "PermanentException", "ResourceException", false], [412, "PreconditionFailedException", "ResourceException", false],
    [418, "UncategorizedException", "ResourceException", false], [429, "UncategorizedException", "ResourceException", false], [500, "InternalServerErrorException", "ResourceException", true],
    [501, "NotSupportedException", "ResourceException", true], [502, "PermanentException", "ResourceException", true], [503, "ServiceUnavailableException", "RetryableException", true],
    [504, "RetryableException", "ResourceException", true],
  ])("a thrown %i is a %s", async (code, name, above, server) => {
    expect(await caught(emulator(one(), `throw { code: ${code}, message: 'm' };`), VERBS[0]![1], `[Number(e.javaException.getCode()), String(e.javaException.getClass().getName()), String(e.javaException.getClass().getSuperclass().getName()), e.javaException.isServerError()]`))
      .toEqual([code, CREST + name, CREST + above, server]);
  });

  it.each([
    ["code", "{ code: '404' }", "/code: Expecting a java.lang.Number but got java.lang.String"],
    ["code", "{ code: true, message: 'm' }", "/code: Expecting a java.lang.Number but got java.lang.Boolean"],
    ...([["7", "lang.Integer"], ["NaN", "lang.Double"], ["1.5", "lang.Double"], ["12345678901", "lang.Long"], ["true", "lang.Boolean"], ["[1]", "util.ArrayList"], ["{ a: 1 }", "util.HashMap"]] as const)
      .map(([value, name]): [string, string, string] => ["message", `{ code: 400, message: ${value} }`, `/message: Expecting a java.lang.String but got java.${name}`]),
  ])("a %s of the wrong type is not a ResourceException", async (_member, value, message) => {
    expect(await caught(emulator(one(), `throw ${value};`), VERBS[0]![1], "(function (j) { return [String(j.getClass().getName()), String(j.getMessage()), j.getCause(), typeof j.getCode, 'detail' in j]; })(e.javaException)"))
      .toEqual(["org.forgerock.json.JsonValueException", message, null, "undefined", false]);
  });

  it("reads an engine error through the script exception AIC puts between", async () => {
    const source = "null.x;", at = `${named(source, ENDPOINT)}#1`;
    const seen = await caught(emulator(one(), source), VERBS[0]![1]) as Seen;
    const text = 'TypeError: Cannot read property "x" from null';
    expect(seen).toMatchObject({ class: "InternalServerErrorException", code: 500, detail: "{  }" });
    expect(seen.causes).toHaveLength(3);
    expect(seen.causes[0]).toMatch(new RegExp(`^${THROWN.replaceAll(".", "\\.")}: ${text}`));
    expect(seen.causes[1]).toMatch(/^javax\.script\.ScriptException: TypeError/);
    expect(seen.causes[2]).toBe(`org.mozilla.javascript.EcmaError: ${text} (${at})`);
  });

  it.each(["throw { code: 500, message: 'm', cause: 'x' };", "var e = new Error('oops'); e.code = 400; e.cause = 'x'; throw e;"])("faults on a code with a `cause` member, which AIC takes for a Java exception: %s", async (source) => {
    expectHarnessFault("idm-exception/unmeasured");
    const response = await runner.eval({ engine: "idm", source: VERBS[0]![1] }, { onCall: emulator(one(), source).onCall });
    expect(JSON.stringify(response)).toContain("`cause` member");
  });

  const hidden = (value: string, members: string) => `throw Object.defineProperties(${value}, ${members});`;
  it.each([
    ["a detail without a code", "throw { message: 'm', detail: { a: 1 } };", 500, "[object Object]", "{  }", "{detail={a=1}, message=m}"],
    ["a cause without a code", "throw { message: 'm', cause: 'x' };", 500, "[object Object]", "{  }", "{cause=x, message=m}"],
    ["a hidden cause", hidden("{ code: 400, message: 'm' }", "{ cause: { value: 'x' } }"), 400, "m", "{  }", "{code=400, message=m}"],
    ["a hidden code and detail", hidden("{ message: 'm' }", "{ code: { value: 404 }, detail: { value: { a: 1 } } }"), 500, "[object Object]", "{  }", "{message=m}"],
    ["a hidden message", hidden("{ code: 404 }", "{ message: { value: 'm' } }"), 404, "[object Object]", "{  }", "{code=404}"],
    ["inherited members", "throw Object.create({ code: 404, message: 'm', detail: { a: 1 } });", 500, "[object Object]", "{  }", "{}"],
    ["a getter, once", "var n = 400; throw { get code() { return ++n; }, message: 'm' };", 401, "m", "{  }", "{code=401, message=m}"],
    ["a getter for a detail, once", "var n = 400; throw { code: 400, message: 'm', get detail() { return { n: ++n }; } };", 400, "m", '{ "n": 401 }', "{code=400, detail={n=401}, message=m}"],
    ["a code that is not a number", "throw { code: NaN, message: 'm' };", 0, "m", "{  }", "{code=NaN, message=m}"],
    ["an infinite code", "throw { code: Infinity, message: 'm' };", -1, "m", "{  }", "{code=9223372036854775807, message=m}"],
  ])("reads %s", async (_name, source, code, message, detail, printed) => {
    expect(await caught(emulator(one(), source), VERBS[0]![1])).toMatchObject({ code, message, detail, causes: chain(source, ENDPOINT, "[object Object]", printed) });
  });

  it.each([
    ["{ a: 1, s: 'x', f: false, h: 1.5, n: null, b: { c: 'x' }, l: [1, 'y'] }", [
      ["d === null || d.isNull()", "false"], ["typeof d.a + typeof d.asMap().a + ('a' in d) + ('get' in d)", "undefinedundefinedfalsetrue"],
      ["d.get('a').asInteger() + 1", "2"], ["d.get('h').asInteger()", "1"], ["d.get('b').get('c').asString()", "x"], ["d.get('l').get(1).asString() + d.get('l').get('01') + d.get('l').size()", 'y"y"2'],
      ["d.get('zz').isNull() + ':' + d.get('zz').get('q').asString()", "true:null"], ["d.isDefined('a') + ',' + d.isDefined('zz')", "true,false"], ["d.get('f').asBoolean() ? 'object' : 'false'", "object"],
      ["d.get('s').asString() === 'x'", "false"], ["d.get('s').asString() == 'x'", "true"], ["JSON.parse(String(d)).b.c", "x"], ["JSON.stringify(d.getObject().get('b'))", '{"c":"x"}'],
      ["d === e.javaException.getDetail()", "true"], ["d.get('a') === d.get('a')", "false"], ["d.get('l').keys()", "[0, 1]"], ["d.get('l').get('0000000001').asString()", "y"],
      ["[d.get('a').getObject(), d.asMap(), d.get('l').getObject()].map(function (o) { return o.getClass().getName(); }).join()", "java.lang.Long,java.util.HashMap,java.util.ArrayList"],
      ["d.get('a').asString()", "/detail/a: Expecting a java.lang.String but got java.lang.Long"], ["d.get('b').get('c').asInteger()", "/detail/b/c: Expecting a java.lang.Number but got java.lang.String"],
      ["d.asList()", "/detail: Expecting a java.util.List but got java.util.HashMap"], ["d.get('l').get(-1)", "/detail/l: List index out of range: -1"],
    ]],
    ["[1, { q: 2 }]", [["d", '[ 1, { "q": 2 } ]'], ["JSON.stringify(d)", JSON.stringify('[ 1, { "q": 2 } ]')], ["d.get(1).get('q').asInteger()", "2"]]],
    ["{ toJSON: 'a' }", [["JSON.stringify(d)", JSON.stringify('{ "toJSON": "a" }')]]],
    ["'d'", [["d.asString()", "d"], ["d", '"d"']]],
    ["null", [["d.isNull()", "false"], ["d", "{  }"], ["d.size()", "0"], ["d.getObject().getClass().getName()", "java.util.LinkedHashMap"], ["d.asString()", "/: Expecting a java.lang.String but got java.util.LinkedHashMap"], ["d.get('zz').get(-1)", "/zz: List index out of range: -1"]]],
    ["{}", [["d.isNull()", "false"], ["d", "{  }"], ["d.getObject().getClass().getName()", "java.util.HashMap"], ["d.asString()", "/detail: Expecting a java.lang.String but got java.util.HashMap"], ["d.get('zz').get(-1)", "/detail/zz: List index out of range: -1"]]],
    ["[]", [["d", "[  ]"], ["d.asMap()", "/detail: Expecting a java.util.Map but got java.util.ArrayList"]]],
    ["7", [["d", "7"], ["d.asString()", "/detail: Expecting a java.lang.String but got java.lang.Integer"]]],
  ] as [string, [string, string][]][])("reads the detail %s as a JsonValue", async (detail, reads) => {
    const list = reads.map(([read]) => `(function () { try { return String(${read}); } catch (x) { return String(x.message).replace(/^.*JsonValueException: /, ""); } })()`);
    expect(await caught(emulator(one(), `throw { code: 400, message: 'm', detail: ${detail} };`), VERBS[0]![1], `(function (d) { return [${list.join()}]; })(e.javaException.getDetail())`)).toEqual(reads.map(([, seen]) => seen));
  });

  it("reads each member as often as AIC, and an Error's message first as the script throws it", async () => {
    const counting = "var n = 0, x = new Error(); x.code = 400; Object.defineProperty(x, 'message', { enumerable: true, get: function () { return 'm' + (++n); } }); throw x;";
    expect(await caught(emulator(one(), counting), VERBS[0]![1], "[String(e.javaException.getMessage()), String(e.javaException.getCause())]")).toEqual(["m2", `${THROWN}: Error: m1 {code=400, message=m2}`]);
    for (const [text, seen] of [["'t' + (++n)", "t1"], ["'[object ' + (++n) + ']'", "[object 1]"]] as const)
      expect(await caught(emulator(one(), `var n = 0; throw { code: 400, get n() { return n; }, toString: function () { return ${text}; } };`), VERBS[0]![1], "[String(e.javaException.getMessage()), String(e.javaException.getCause())]"))
        .toEqual([seen, `${THROWN}: ${seen} {code=400, toString={}, n=1}`]);
    expect(await caught(emulator(one(), "throw { code: 400, toString: function () { throw 'no'; } };"), VERBS[0]![1], "[String(e.javaException.getMessage()), String(e.javaException.getCause())]"))
      .toEqual(["[object Object]", `${THROWN}: [object Object] {code=400, toString={}}`]);
    const once = "var n = 0; throw Object.defineProperty({ code: 401 }, 'javaException', { enumerable: true, get: function () { return ++n; } });";
    expect(await caught(emulator(one(), once), VERBS[0]![1], "[Number(e.javaException.getCode()), String(e.javaException.getCause())]")).toEqual([401, `${THROWN}: [object Object] {code=401, javaException=1}`]);
  });

  it.each(["{ code: 400, message: 7, cause: 'x' }", "{ code: '4', cause: 'x' }"])("lets a wrong type win over a thrown cause: %s", async (value) => {
    expect(await caught(emulator(one(), `throw ${value};`), VERBS[0]![1], "[String(e.javaException.getClass().getName()), e.javaException.getCause()]")).toEqual(["org.forgerock.json.JsonValueException", null]);
  });

  it("answers REST with an empty 500 for a code of 0 a caller lets through (assumed)", async () => {
    const emu = emulator(one(), "if (request.action === 'inner') throw { code: 0, message: 'm' }; openidm.action('endpoint/x', 'inner', {});");
    expect(await emu.request({ method: "POST", path: "endpoint/x", query: { _action: "go" }, body: {} })).toMatchObject({ status: 500, body: null, rawBody: "", provenance: expect.arrayContaining([expect.objectContaining({ kind: "assumed", behavior: expect.stringContaining("code of 0 or below") })]) });
  });

  it("stringifies a detail as the text it prints", async () => {
    expect(await caught(emulator(one(), "throw { code: 400, message: 'm', detail: { a: 1 } };"), VERBS[0]![1], "JSON.stringify({ d: e.javaException.getDetail() }) + JSON.stringify(e.javaException.getDetail())"))
      .toBe(JSON.stringify({ d: '{ "a": 1 }' }) + JSON.stringify('{ "a": 1 }'));
  });

  it.each(["{ code: NaN, message: 'm' }", "{ code: 400, message: NaN }"])("answers REST with an empty 500 for %s", async (value) => {
    expect(await emulator(one(), `throw ${value};`).request({ method: "POST", path: "endpoint/x", query: { _action: "go" }, body: {} })).toMatchObject({ status: 500, body: null, rawBody: "" });
  });

  it.each([[503, [true, true, false]], [400, [true, false, true]]])("a thrown %i is an instance of what is above it", async (code, seen) => {
    const READS = "(function () { var one = {}, k = e.javaException.getClass(); [503, 504, 400].forEach(function (c) { try { openidm.action('endpoint/x', 'go', { c: c }); } catch (o) { one[c] = o.javaException.getClass(); } }); return [k.getSuperclass().isInstance(e.javaException), one[504].isInstance(e.javaException), one[400].isInstance(e.javaException)]; })()";
    expect(await caught(emulator(one(), "throw { code: request.content.c, message: 'm' };"), `openidm.action('endpoint/x', 'go', { c: ${code} })`, READS)).toEqual(seen);
  });
});

const calling = (source: string) => () => emulator(one(), source);
describe("a throw no probe made", () => {
  const evidence = async (emu: IdmEmulator, args: [string, string | null, object] = ["endpoint/x", null, {}]) =>
    (await emu.hostRequest({ type: "call", id: "t", seq: 0, method: "create", args: args as never }));
  it.each([
    ["{ code: 404, message: 'm' }", false], ["{ code: 298, message: 'm' }", true], ["{ code: 400, message: 7 }", false], ["{ code: 400, message: true }", false], ["{ code: [] }", true],
    ["{ code: 400.5, message: 'm' }", false], ["{ code: 400.1, message: 'm' }", false], ["{ code: Infinity }", true], ["''", false],
  ])("throw %s is assumed: %s", async (value, assumed) => {
    const { provenance } = await evidence(emulator(one(), `throw ${value};`));
    expect(provenance.some((entry) => entry.kind === "assumed" && entry.behavior.includes("no probe threw"))).toBe(assumed);
  });

  it.each([
    ["{ code: 400, message: 'm' }", false], ["{ code: 400.5, message: 'm' }", true], ["{ code: 400, message: true }", true], ["''", true],
  ])("a hook's throw %s is assumed: %s", async (value, assumed) => {
    const { provenance } = await evidence(emulator(one({ onCreate: js(`throw ${value};`) })), ["managed/one", null, {}]);
    expect(provenance.some((entry) => entry.kind === "assumed" && entry.behavior.includes("no probe threw"))).toBe(assumed);
  });

  it.each([[false, false], [true, true]])("a policy refusal's detail kept by a rethrow (%s) is assumed: %s", async (rethrow, assumed) => {
    const refused = "openidm.create('managed/one', null, { need: 5 });";
    const emu = emulator(one({}, { need: { type: "string" } }), rethrow ? `try { ${refused} } catch (e) { throw e.javaException; }` : refused);
    const result = await evidence(emu);
    expect(result.body).toMatchObject({ detail: { failedPolicyRequirements: [{ property: "need" }] } });
    expect(result.provenance.some((entry) => entry.kind === "assumed" && entry.behavior.includes("`e.javaException`"))).toBe(assumed);
  });

  const LOOP = "var x = {}; x.self = x; throw x;";
  it.each([
    ["an endpoint", calling(LOOP)],
    ["a hook's own object", () => emulator(one({ onCreate: js("object.self = object; throw { code: 400, detail: object };") }, { p: { type: "string" } }))],
    ["a Java map with a key that is not a string", calling("var m = new java.util.HashMap(); m.put(java.lang.Integer.valueOf(5), 'v'); throw { code: 400, detail: m };")],
    ["a Java map with a null key", calling("var m = new java.util.HashMap(); m.put(null, 'v'); throw { code: 400, detail: m };")],
    ["a Java object", calling("throw { code: 400, detail: new java.lang.Object() };")],
    ["a record that holds itself", calling("openidm.create('managed/one', 'r', {}); var x = openidm.read('managed/one/r'); x.self = x; throw { code: 400, detail: x };")],
    ["a record that holds itself through another object", calling("openidm.create('managed/one', 'r', {}); var x = openidm.read('managed/one/r'); x.child = { parent: x }; throw { code: 400, detail: x };")],
    ["a getter that throws", calling("throw { get a() { throw 'no'; } };")],
    ["a property's onValidate", () => emulator(one({}, { p: { type: "string", onValidate: js(LOOP) } }))],
    ["a property's onStore", () => emulator(one({}, { p: { type: "string", onStore: js(LOOP) } }))],
  ])("faults by name on a value that does not print: %s", async (name, make) => {
    expectHarnessFault("idm-exception/unmeasured");
    const result = await evidence(make(), /^a (property|hook)/.test(name) ? ["managed/one", null, { p: "v" }] : undefined);
    expect(JSON.stringify(result)).toContain("does not print");
  });

  it("does not let a journey node take a thrown 200 for a success", async () => {
    const emu = emulator(one({ onCreate: js("throw { code: 200, message: 'm' };") }));
    const evidence = new Evidence();
    await expect(evidence.run(() => idmCall(emu, evidence, "create", ["managed/one", null, {}], true))).rejects.toThrow("fails with a code of 200");
  });
});

describe("a failure a script did not make itself", () => {
  const MISSING = "openidm['delete']('managed/one/none', null);";
  const GONE = "No Such Entry: The search base entry 'uid=none,ou=one,ou=managed,dc=openidm,dc=example,dc=com' does not exist";
  const hook = (source: string) => emulator(one({ onUpdate: js(source) }));
  const HOOKED = "(openidm.create('managed/one', 'r', {}), openidm.update('managed/one/r', null, { a: 'b' }))";

  it("keeps its class and message when uncaught, and names the wrapper as its cause", async () => {
    const causes = [`${THROWN}: ${GONE} {code=404, reason=Not Found, message=${GONE}}`];
    const seen = { class: "NotFoundException", code: 404, message: GONE };
    expect(await caught(emulator(one(), MISSING), VERBS[0]![1])).toEqual({ ...seen, detail: "{  }", causes });
    expect(await caught(hook(MISSING), HOOKED)).toEqual({ ...seen, detail: "null", causes });
  });

  it("becomes a 500 when a script catches it and throws it again", async () => {
    const source = `try { ${MISSING} } catch (e) { throw e; }`, text = `JavaException: ${CREST}NotFoundException: ${GONE}`;
    const causes = (script: string) => chain(source, script, text, `{fileName=${named(source, script)}, lineNumber=1}`);
    const seen = { class: "InternalServerErrorException", code: 500 };
    expect(await caught(emulator(one(), source), VERBS[0]![1])).toEqual({ ...seen, message: text, detail: "{  }", causes: causes(ENDPOINT) });
    expect(await caught(hook(source), HOOKED)).toEqual({ ...seen, message: "Internal Server Error", detail: "null", causes: causes("managed:one:onUpdate") });
  });

  it("survives when the script throws the Java exception instead", async () => {
    const source = `${DEEP} deep(false, function () { ${MISSING} });`;
    const causes = [GONE]; // the directory's own exception, which prints without its class
    for (const [emu, call, detail] of [[emulator(one(), source), VERBS[0]![1], "{  }"], [hook(source), HOOKED, "null"]] as const)
      expect(await caught(emu, call)).toEqual({ class: "NotFoundException", code: 404, message: GONE, detail, causes });
  });

  it("keeps the detail of a policy refusal, over REST as well", async () => {
    const refused = "openidm.create('managed/one', null, { need: 5 });", need = { need: { type: "string" } };
    const seen = { class: "ForbiddenException", code: 403, message: "Policy validation failed", detail: expect.stringContaining("failedPolicyRequirements") };
    const emu = emulator(one({}, need), refused);
    expect(await caught(emu, VERBS[0]![1])).toMatchObject(seen);
    expect(await emu.request({ method: "POST", path: "endpoint/x", query: { _action: "go" }, body: {} })).toMatchObject({ status: 403, body: { detail: { result: false, failedPolicyRequirements: [{ property: "need" }] } } });
    expect(await caught(emulator(one({ onUpdate: js(refused) }, need)), HOOKED)).toMatchObject(seen);
  });

  it("answers REST with the 500 too", async () => {
    const emu = hook(`try { ${MISSING} } catch (e) { throw e; }`);
    await emu.request({ method: "PUT", path: "managed/one/r", headers: { "If-None-Match": "*" }, body: {} });
    expect(await emu.request({ method: "PUT", path: "managed/one/r", body: { a: "b" } }))
      .toMatchObject({ status: 500, body: { code: 500, reason: "Internal Server Error", message: "Internal Server Error" } });
  });
});

describe("a managed hook's throw, to the script that wrote the record", () => {
  const seed = "openidm.create('managed/one', 'r', { a: 'a' })";
  const HOOKS: [string, string][] = [
    ["onCreate", seed],
    ["postCreate", seed],
    ["onUpdate", `(${seed}, openidm.update('managed/one/r', null, { a: 'b' }))`],
    ["onUpdate", `(${seed}, openidm.patch('managed/one/r', null, [{ operation: 'replace', field: '/a', value: 'b' }]))`],
    ["postUpdate", `(${seed}, openidm.update('managed/one/r', null, { a: 'b' }))`],
    ["onDelete", `(${seed}, openidm['delete']('managed/one/r', null))`],
    ["postDelete", `(${seed}, openidm['delete']('managed/one/r', null))`],
    ["onRead", `(${seed}, openidm.read('managed/one/r'))`],
    ["onValidate", seed],
  ];
  it.each(HOOKS)("%s keeps its causes, and a detail of null when it threw none: %s", async (name, call) => {
    const source = "throw { code: 500, message: 'Internal Service Error' };";
    expect(await caught(emulator(one({ [name]: js(source) })), call)).toEqual({
      class: "InternalServerErrorException", code: 500, message: "Internal Service Error", detail: "null",
      causes: chain(source, `managed:one:${name}`, "[object Object]", "{code=500, message=Internal Service Error}"),
    } satisfies Seen);
  });

  it.each(THROWS)("throw %s", async (value, name, code, message, text, printed) => {
    const source = `throw ${value};`;
    expect(await caught(emulator(one({ onCreate: js(source) })), seed)).toEqual({
      class: name, code, message: message.hook, detail: "null", causes: chain(source, "managed:one:onCreate", text, printed),
    } satisfies Seen);
  });

  it("keeps a thrown detail, over REST as well", async () => {
    const emu = emulator(one({ onCreate: js("throw { code: 400, message: 'm', detail: { a: 1 } };") }));
    expect(await caught(emu, seed)).toMatchObject({ code: 400, detail: '{ "a": 1 }' });
    expect((await emu.request({ method: "POST", path: "managed/one", query: { _action: "create" }, body: {} })).body).toEqual({ code: 400, reason: "Bad Request", message: "m", detail: { a: 1 } });
  });

  it("reaches the client's caller through an endpoint", async () => {
    const inner = "throw { code: 500, message: 'Internal Service Error' };";
    const emu = emulator(one({ onUpdate: js(inner) }), `openidm.update('managed/one/r', null, { a: 'b' });`);
    expect(await caught(emu, `(${seed}, openidm.action('endpoint/x', 'go', {}))`)).toEqual({
      class: "InternalServerErrorException", code: 500, message: "Internal Service Error", detail: "{  }",
      causes: [`${THROWN}: [object Object] {code=500, reason=Internal Server Error, message=Internal Service Error}`],
    } satisfies Seen);
  });
});

describe("a property hook's throw", () => {
  const source = "throw { code: 500, message: 'm' };";
  const create = "openidm.create('managed/one', null, { p: 'v' })";
  it("is a 403 with no cause from onValidate", async () => {
    expect(await caught(emulator(one({}, { p: { type: "string", onValidate: js(source) } })), create))
      .toEqual({ class: "ForbiddenException", code: 403, message: "{code=500, message=m}", detail: "null", causes: [] } satisfies Seen);
  });
  it.each(["onStore", "onRetrieve"])("names %s, and keeps the throw below it", async (name) => {
    expect(await caught(emulator(one({}, { p: { type: "string", [name]: js(source) } })), name === "onStore" ? create : "(openidm.create('managed/one', 'r', { p: 'v' }), openidm.read('managed/one/r'))")).toEqual({
      class: "InternalServerErrorException", code: 500, message: `p ${name} script encountered exception`, detail: "null",
      causes: chain(source, `schema:p:${name}`, "[object Object]", "{code=500, message=m}"),
    } satisfies Seen);
  });
});
