/**
 * Sol r2 P2-3: what an IDM script sees when it catches an emulated CREST error, compared field for
 * field with the live captures (probe-pol and probe-def, sandbox, 2026-11-08; docs/api/10). The
 * `err` function is the probes' own capture code, verbatim. Members no probe read fault
 * `idm-exception/unmeasured` instead of answering for the emulator's own exception class.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectEmulationFailure, expectHarnessFault } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator, type ManagedType } from "../../src/idm/index.ts";
import { HostCallError, RhinoRunner } from "../../src/runner.ts";
import type { JsonValue } from "../../src/protocol.ts";

const ERR = `function err(e) {
  var o = {name: String(e.name), message: String(e.message), str: String(e)};
  try { o.jclass = String(e.javaException.getClass().getName()); } catch (x) { o.jclass = "n/a: " + x; }
  try { o.code = Number(e.javaException.getCode()); } catch (x) { o.code = "n/a"; }
  try { o.detail = String(e.javaException.getDetail()); } catch (x) { o.detail = "n/a"; }
  try { o.reason = String(e.javaException.getReason()); } catch (x) { o.reason = "n/a"; }
  return o;
}`;

// The probes' shared properties (probe-pol note.md); zzemu_pol has required: [], zzemu_pol2 no required key.
const properties = { text: { type: "string" }, zready: { type: "boolean", default: true } };
const pol: ManagedType = { name: "zzemu_pol", schema: { required: [], properties } };
const pol2: ManagedType = { name: "zzemu_pol2", schema: { properties } };

const forbidden = (detail: string) => ({
  name: "JavaException",
  message: "org.forgerock.json.resource.ForbiddenException: Policy validation failed",
  str: "JavaException: org.forgerock.json.resource.ForbiddenException: Policy validation failed",
  jclass: "org.forgerock.json.resource.ForbiddenException",
  code: 403,
  detail,
  reason: "Forbidden",
});

describe("a caught emulated CREST error matches the captured observation", () => {
  let runner: RhinoRunner;
  beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
  afterAll(async () => { await runner?.close(); });
  const observe = async (call: string) => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol, pol2] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `${ERR} var out; try { ${call}; out = "no error"; } catch (e) { out = err(e); } out;` },
      { onCall: emu.onCall });
    expect(response.error).toBeNull();
    return response.value;
  };

  // `reason` was not read on the 403s (probe-pol's err had no getReason line); "Forbidden" is CREST's phrase, assumed.
  it.each([
    ["probe-pol NEG-text-num", "openidm.create('managed/zzemu_pol', null, {text: 5})",
      '{ "result": false, "failedPolicyRequirements": [ { "policyRequirements": [ { "params": { "invalidType": "number", "validTypes": [ "string" ] }, "policyRequirement": "VALID_TYPE" } ], "property": "text" } ] }'],
    ["probe-pol X-zready-null", "openidm.create('managed/zzemu_pol', null, {zready: null})",
      '{ "result": false, "failedPolicyRequirements": [ { "policyRequirements": [ { "policyRequirement": "NOT_NULL" } ], "property": "zready" } ] }'],
    ["probe-pol2 Q1", "openidm.create('managed/zzemu_pol2', null, {text: null})",
      '{ "result": false, "failedPolicyRequirements": [ { "policyRequirements": [ { "params": { "invalidType": "null", "validTypes": [ "string" ] }, "policyRequirement": "VALID_TYPE" } ], "property": "text" } ] }'],
  ])("%s", async (_name, call, detail) => {
    expect(await observe(call)).toEqual(forbidden(detail));
  });

  // Discriminating: before sol-r2 the message named "HostCalls$HostException" and detail was the multi-line pretty form.
  // The capture was a delete on a type IDM could not serve (zzemu_def5); the emulator faults an undeclared
  // type's route, so the comparable 404 is a missing record. The class, code, detail and reason fields are
  // compared exactly; the message names a record rather than a type, and is the emulator's own.
  it("probe-def's 404: NotFoundException, reason Not Found, and a Java-null detail", async () => {
    const observed = await observe("openidm.delete('managed/zzemu_pol/zzemu-nope', null)") as Record<string, unknown>;
    const { name, jclass, code, detail, reason } = observed;
    expect({ name, jclass, code, detail, reason }).toEqual({
      name: "JavaException", jclass: "org.forgerock.json.resource.NotFoundException", code: 404, detail: "null", reason: "Not Found",
    });
    expect(observed.str).toBe(`JavaException: ${String(observed.message)}`);
    expect(observed.message).toMatch(/^org\.forgerock\.json\.resource\.NotFoundException: /);
  });

  it.each([
    ["a Java member the emulator does not reproduce", "e.javaException.getStackTrace()"],
    ["its bean property", "e.javaException.stackTrace"],
    ["a string in the detail that needs an escape", "String(e.javaException.getDetail())", { a: "\n" }],
    ["a number AIC may print with an exponent", "String(e.javaException.getDetail())", { a: 1.5e9 + 0.5 }],
    ["a member of the detail no probe read", "e.javaException.getDetail().required()", { a: 1 }],
    ["setting a member of the detail", "e.javaException.getDetail().a = 1", { a: 1 }],
    ["Object.keys of the detail", "Object.keys(e.javaException.getDetail())", { a: 1 }],
    ["for…in over the detail", "(function () { for (var x in e.javaException.getDetail()) return x; })()", { a: 1 }],
    ["an index of the detail", "e.javaException.getDetail()[0]", [1]],
    ["a refusal in an empty detail", "e.javaException.getDetail().asString()", {}],
    ["get(null) of the detail", "e.javaException.getDetail().get(null)", { a: 1 }],
    ["whether a null member of the detail is defined", "e.javaException.getDetail().isDefined('a')", { a: null }],
    // sol-r3 P2-2: membership and enumeration used to answer from the local HostException (true, its
    // whole member list) or from the shim's empty inventory (false), with no fault.
    ["`in` for an index", "0 in e.javaException"],
    ["Object.keys", "Object.keys(e.javaException)"],
    ["for…in", "(function () { var k = []; for (var x in e.javaException) k.push(x); return k; })()"],
    ["JSON.stringify", "JSON.stringify(e.javaException)"],
    ["a member of the class no probe read", "e.javaException.getClass().getModifiers()"],
    ["its bean property", "e.javaException.getClass().modifiers"],
    ["a member of its package", "String(e.javaException.getClass().getPackage())"],
    ["Object.keys of the class", "Object.keys(e.javaException.getClass())"],
    ["JSON.stringify of the class", "JSON.stringify(e.javaException['class'])"],
    ["the class above a class no probe read", "e.javaException.getClass().getSuperclass()", {}, "org.forgerock.json.resource.ZzException"],
    ["the class above ResourceException", "e.javaException.getClass().getSuperclass().getSuperclass()"],
    ["a cause no probe read", "e.javaException.getCause()"],
    ["its bean property", "e.javaException.cause"],
  ] as [string, string, JsonValue?, string?][])("%s faults idm-exception/unmeasured", async (_name, read, detail = {}, name = "org.forgerock.json.resource.BadRequestException") => {
    expectHarnessFault("idm-exception/unmeasured");
    const onCall = () => { throw new HostCallError({ class: name, code: 400, message: "no", detail }); };
    const response = await runner.eval({ engine: "idm", source: `${ERR} var out; try { openidm.read('x'); } catch (e) { out = ${read}; } out;` }, { onCall });
    expect(response.outcome).not.toBe("ok");
    expect(JSON.stringify(response)).toContain("idm-exception/unmeasured");
  });

  // sol-r3 P2-2: a name a read admits answers `in` truthfully (the member exists on AIC's object
  // too), and the direct reads still work, so the gate is consistent between read and membership.
  it("`in` is true for every admitted member and for getClass", async () => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `var out; try { openidm.create('managed/zzemu_pol', null, {text: 5}); } catch (e) {
      var j = e.javaException;
      out = ['getCode', 'getDetail', 'getReason', 'toString', 'getClass'].map(function (n) { return n in j; })
        .concat([Number(j.getCode())]); } out;` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    expect(response.value).toEqual([true, true, true, true, true, 403]);
  });

  // docs/api/24 (2026-12-27): the members, their beans, and a name the object does not have.
  it("getMessage, the beans and isServerError read as captured", async () => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `var out; try { openidm.create('managed/zzemu_pol', null, {text: 5}); } catch (e) {
      var j = e.javaException;
      out = { message: String(j.getMessage()), localized: String(j.getLocalizedMessage()), text: String(j.toString()),
        code: Number(j.code), reason: String(j.reason), same: j.message === j.getMessage(), detail: String(j.detail) === String(j.getDetail()),
        server: [j.isServerError(), j.serverError], has: ['getMessage', 'message', 'getStackTrace', 'nope'].map(function (n) { return n in j; }),
        absent: typeof j.nope }; } out;` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    expect(response.value).toEqual({
      message: "Policy validation failed", localized: "Policy validation failed",
      text: "org.forgerock.json.resource.ForbiddenException: Policy validation failed",
      code: 403, reason: "Forbidden", same: true, detail: true, server: [false, false],
      has: [true, true, true, false], absent: "undefined",
    });
  });

  // docs/api/24 (2026-12-29): each expression and answer is a row of the probe, run on both exceptions.
  it.each([
    ["NotFoundException", "openidm['delete']('managed/zzemu_pol/one', null)"],
    ["PreconditionFailedException", "openidm.create('managed/zzemu_pol', 'taken', {})"],
  ])("getClass() of a caught %s answers as captured", async (simple, call) => {
    const full = `org.forgerock.json.resource.${simple}`;
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const rows: [string, unknown][] = [
      ["j.getClass().getName()", `object:${full}`], ["j.getClass().getSimpleName()", `object:${simple}`],
      ["j.getClass().getCanonicalName()", `object:${full}`], ["j.getClass().getTypeName()", `object:${full}`],
      ["j.getClass()", `object:class ${full}`], ["j.getClass().toString()", `object:class ${full}`],
      ["j['class'].name", `object:${full}`], ["j.getClass().name", `object:${full}`], ["j.getClass().simpleName", `object:${simple}`],
      ["j.getClass().getSuperclass().getName()", "object:org.forgerock.json.resource.ResourceException"],
      ["j.getClass().getPackage().getName()", "object:org.forgerock.json.resource"],
      ["j.getClass() === j.getClass()", "boolean:true"], ["j.getClass() == j.getClass()", "boolean:true"], ["j.getClass().equals(j.getClass())", "boolean:true"],
      [`j.getClass().getName() == '${full}'`, "boolean:true"], [`j.getClass().getName() === '${full}'`, "boolean:false"],
      [`(function(){switch(j.getClass().getName()){case '${full}':return 'hit';default:return 'miss';}})()`, "string:miss"],
      ["j.getClass().getName().endsWith('Exception')", "boolean:true"], [`j.getClass().getName().indexOf('${simple}')`, "number:28"],
      [`/${simple}/.test(j.getClass().getName())`, "boolean:true"], ["j.getClass().getName().length()", `number:${full.length}`],
      ["j.getClass().getName().length", "function:function length() {/*\nint length()\n*/}\n"],
      ["JSON.stringify({a:j.getClass().getName()})", `string:{"a":"${full}"}`],
      ["j.getClass", "function:function getClass() {/*\njava.lang.Class getClass()\n*/}\n"],
      ["j.getClass().isInstance(j)", "boolean:true"], ["j.getClass().nope", "undefined:undefined"],
      ["'getName' in j.getClass()", "boolean:true"], ["'nope' in j.getClass()", "boolean:false"],
    ];
    const response = await runner.eval({ engine: "idm", source: `var j, out; openidm.create('managed/zzemu_pol', 'taken', {}); try { ${call}; } catch (e) { j = e.javaException; }
      out = [${rows.map(([read]) => `function () { return ${read}; }`).join(",")}].map(function (read) { var v = read(); return typeof v + ':' + String(v); });
      try { j.getClass(1); } catch (x) { out.push(String(x).replace(/ \\(.*$/, '')); } out;` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    const seen = response.value as string[];
    expect(rows.map(([read], n) => [read, seen[n]])).toEqual(rows);
    expect(seen[rows.length]).toBe("InternalError: Can't find method java.lang.Object.getClass(number).");
  });

  // docs/api/24 (2026-12-29): each expression and answer is a row of the probe.
  const seen = async (setup: string, call: string, reads: readonly string[]) => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `var j, c, out; ${setup}; try { ${call}; } catch (e) { j = e.javaException; }
      out = [${reads.map((read) => `function () { return ${read}; }`).join(",")}].map(function (read) { try { var v = read(); return typeof v + ':' + String(v); } catch (x) { return String(x).replace(/ \\([^(]*$/, ''); } }); out;` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    return response.value as string[];
  };
  const TAKE = "openidm.create('managed/zzemu_pol', 'taken', {})";
  it.each([
    ["a missing record's delete", "", "openidm['delete']('managed/zzemu_pol/one', null)", "EntryNotFoundException"],
    ["a missing record's patch", "", "openidm.patch('managed/zzemu_pol/one', null, [{operation: 'replace', field: '/text', value: 'x'}])", "EntryNotFoundException"],
    ["a missing record's update", "", "openidm.update('managed/zzemu_pol/one', null, {})", "EntryNotFoundException"],
    ["a delete with another revision", TAKE, "openidm['delete']('managed/zzemu_pol/taken', 'zz')", "AssertionFailureException"],
    ["a create on a taken id", TAKE, "openidm.create('managed/zzemu_pol', 'taken', {})", "ConstraintViolationException"],
  ])("getCause() of %s is the directory's own exception", async (_name, setup, call, simple) => {
    const rows: [string, string][] = [
      ["typeof j.getCause", "string:function"], ["'getCause' in j", "boolean:true"], ["'cause' in j", "boolean:true"],
      ["j.getCause", "function:function getCause() {/*\njava.lang.Throwable getCause()\n*/}\n"],
      ["j.cause === j.getCause()", "boolean:true"], ["j.getCause() === j.getCause()", "boolean:true"],
      ["j.getCause(1)", "InternalError: Can't find method java.lang.Throwable.getCause(number)."],
      ["(c = j.getCause()).getClass().getName()", `object:org.forgerock.opendj.ldap.${simple}`], ["c.getClass().getSimpleName()", `object:${simple}`],
      ["c.getClass().getSuperclass().getName()", "object:org.forgerock.opendj.ldap.LdapException"],
      ["String(c) === String(j.getMessage())", "boolean:true"], ["c.toString() == j.getMessage()", "boolean:true"], ["c.getMessage() == j.getMessage()", "boolean:true"],
      ["c.message == c.getLocalizedMessage()", "boolean:true"], ["c.getCause()", "object:null"], ["c.cause", "object:null"],
      ["typeof c.getCode", "string:undefined"], ["'getResultCode' in c", "boolean:true"], ["c.nope", "undefined:undefined"],
    ];
    const got = await seen(setup, call, rows.map(([read]) => read));
    expect(rows.map(([read], n) => [read, got[n]])).toEqual(rows);
  });

  it.each([
    ["an update with another revision", TAKE, "openidm.update('managed/zzemu_pol/taken', 'zz', {text: 'x'})", "PreconditionFailedException"],
    ["a patch with another revision", TAKE, "openidm.patch('managed/zzemu_pol/taken', 'zz', [{operation: 'replace', field: '/text', value: 'x'}])", "PreconditionFailedException"],
    ["a patch that policy refuses", TAKE, "openidm.patch('managed/zzemu_pol/taken', null, [{operation: 'replace', field: '/text', value: 5}])", "ForbiddenException"],
    ["an action a record does not have", TAKE, "openidm.action('managed/zzemu_pol/taken', 'zznope', {})", "BadRequestException"],
    ["a filter that does not parse", "", "openidm.query('managed/zzemu_pol', {_queryFilter: '(('})", "BadRequestException"],
  ])("getCause() of %s is null", async (_name, setup, call, simple) => {
    expect(await seen(setup, call, ["j.getClass().getSimpleName()", "typeof j.getCause", "j.getCause()", "j.cause"]))
      .toEqual([`object:${simple}`, "string:function", "object:null", "object:null"]);
  });

  it("getCause() of a create that policy refuses is the policy script's throw", async () => {
    expect(await seen("", "openidm.create('managed/zzemu_pol', null, {text: 5})", ["j.getMessage()", "j.getCause().getClass().getName()", "j.getCause().getMessage()",
      "j.getCause().getClass().getSuperclass().getName()", "j.getCause().getCause().getClass().getName()", "j.getCause().getCause()", "j.getCause().getCause().getCause()"])).toEqual([
      "object:Policy validation failed", "object:org.forgerock.openidm.script.ScriptThrownException", "object:[object Object]", "object:javax.script.ScriptException",
      "object:org.mozilla.javascript.JavaScriptException", "object:org.mozilla.javascript.JavaScriptException: [object Object] (/opt/openidm/bin/defaults/script/policyFilter.js#69)", "object:null"]);
  });

  it("getCause() of a patch with an unknown operation names it", async () => {
    const cause = "java.lang.IllegalArgumentException", message = "Invalid patch operation type zz";
    expect(await seen(TAKE, "openidm.patch('managed/zzemu_pol/taken', null, [{operation: 'zz', field: '/text', value: 's'}])", ["j.getClass().getSimpleName()", "j.getMessage()", "j.getCause().getClass().getName()",
      "j.getCause()", "j.getCause().getMessage()", "j.getCause().getClass().getSuperclass().getName()", "j.getCause().getCause()"])).toEqual(["object:BadRequestException",
      "object:The request could not be processed because the provided content is not a valid JSON patch.", `object:${cause}`, `object:${cause}: ${message}`, `object:${message}`, "object:java.lang.RuntimeException", "object:null"]);
  });

  it("getCause() of a policy evaluator's own refusal is what it gave", async () => {
    const policy = () => { throw new HostCallError({ class: "org.forgerock.json.resource.ForbiddenException", code: 403, message: "no", detail: {}, cause: null }); };
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner, { policy });
    for (const on of [emu, emu.fork()]) {
      const response = await runner.eval({ engine: "idm", source: "try { openidm.create('managed/zzemu_pol', null, {}); } catch (e) { String(e.javaException.getCause()); }" }, { onCall: on.onCall });
      expect(response).toMatchObject({ error: null, value: "null" });
    }
  });

  it("a policy evaluator's own class reaches the script", async () => {
    const policy = () => { throw new HostCallError({ class: "example.Policy", code: 412, message: "no", detail: {}, cause: null }); };
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner, { policy });
    const response = await runner.eval({ engine: "idm", source: "try { openidm.create('managed/zzemu_pol', null, {}); } catch (e) { String(e.javaException.getClass().getName()); }" }, { onCall: emu.onCall });
    expect(response).toMatchObject({ error: null, value: "example.Policy" });
  });

  it.each([
    ["an unknown action on a record that is not there", "openidm.action('managed/zzemu_pol/none', 'zznope', {})", "Action zznope is not supported."],
    ["a route below a record that is not a relationship", "openidm['delete']('managed/zzemu_pol/none/nope', null)", "Resource 'managed/zzemu_pol/none/nope' not found"],
  ])("getCause() is null for %s", async (_name, call, message) => {
    expect(await seen(TAKE, call, ["j.getMessage()", "j.getCause()"])).toEqual([`object:${message}`, "object:null"]);
  });

  it("names a patch's policy failure in the words AIC uses", async () => {
    expect(await seen(TAKE, "openidm.patch('managed/zzemu_pol/taken', null, [{operation: 'replace', field: '/text', value: 5}])", ["j.getMessage()"])).toEqual(["object:Failed policy validation"]);
  });

  it.each([
    ["a member of a cause no probe read", "openidm['delete']('managed/zzemu_pol/one', null)", "j.getCause().getStackTrace()"],
    ["the value of a policy script's throw", "openidm.create('managed/zzemu_pol', null, {text: 5})", "j.getCause().getValue()"],
    ["the value of the exception below it", "openidm.create('managed/zzemu_pol', null, {text: 5})", "j.getCause().getCause().value"],
    ["JSON.stringify of a cause", "openidm['delete']('managed/zzemu_pol/one', null)", "JSON.stringify(j.getCause())"],
    ["Object.keys of a cause", "openidm['delete']('managed/zzemu_pol/one', null)", "Object.keys(j.getCause())"],
  ])("%s faults idm-exception/unmeasured, and typeof getCause does not", async (_name, call, read) => {
    expect(await seen("", call, ["typeof j.getCause"])).toEqual(["string:function"]);
    expectHarnessFault("idm-exception/unmeasured");
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `var j; try { ${call}; } catch (e) { j = e.javaException; } ${read};` }, { onCall: emu.onCall });
    expect(JSON.stringify(response)).toContain("idm-exception/unmeasured");
  });

  it("names a tenant's own realm-prefixed type in the directory as a custom one", async () => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ ...pol, name: "alpha_lock" }] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `var m; openidm.create('managed/alpha_lock', 'one', {}); try { openidm.create('managed/alpha_lock', 'one', {}); } catch (e) { m = String(e.message); } m;` }, { onCall: emu.onCall });
    expect(response.value).toContain("'uid=one,ou=alpha_lock,ou=managed,dc=openidm,dc=example,dc=com'");
  });

  // docs/api/10 (2026-12-29). The message is the script's; REST sends it HTML-escaped.
  it("gives each conflict of a record the class and message the tenant gave it", async () => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ ...pol, schema: { required: [], properties: { code: { type: "string" } } } }] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `var R = 'managed/zzemu_pol/', out = [];
      function caught(f) { try { f(); out.push('ok'); } catch (e) { var j = e.javaException; out.push([String(j.getClass().getName()).split('.').pop(), Number(j.getCode()), String(e.message).replace(/^[^ ]+ /, ''), String(j.getDetail())]); } }
      openidm.create('managed/zzemu_pol', 'one', { code: 'a' }); openidm.patch(R + 'one', null, [{ operation: 'replace', field: '/code', value: 'b' }]);
      caught(function () { openidm['delete'](R + 'one', '0'); });
      caught(function () { openidm.patch(R + 'one', '0', [{ operation: 'replace', field: '/code', value: 'c' }]); });
      caught(function () { openidm.update(R + 'one', '0', { code: 'c' }); });
      caught(function () { openidm.update(R + 'one', '0', { code: 'b' }); });
      caught(function () { openidm.create('managed/zzemu_pol', 'one', {}); });
      caught(function () { var made = openidm.create('managed/zzemu_pol', 'fresh', { _rev: '7', code: 'b' }); if (made._rev !== '0' || openidm.read(R + 'fresh').code !== 'b') throw 'not created'; });
      caught(function () { openidm.create('managed/zzemu_pol', 'one', { _rev: '0', code: 'b' }); });
      caught(function () { openidm.create('managed/zzemu_pol', 'one', { _rev: '1', code: 'c' }); });
      caught(function () { openidm['delete'](R + 'gone', '0'); });
      caught(function () { openidm.patch(R + 'gone', '0', []); });
      out;` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    const dn = (id: string) => `uid=${id},ou=zzemu_pol,ou=managed,dc=openidm,dc=example,dc=com`;
    const stale = ["PreconditionFailedException", 412, "The resource could not be accessed because the expected version '0' does not match the current version '1'", "null"];
    const gone = ["NotFoundException", 404, `No Such Entry: The search base entry '${dn("gone")}' does not exist`, "null"];
    const taken = ["PreconditionFailedException", 412, `Entry Already Exists: The entry '${dn("one")}' cannot be added because an entry with that name already exists`, "null"];
    expect(response.value).toEqual([
      ["PreconditionFailedException", 412, `Assertion Failed: Entry ${dn("one")} cannot be removed because the request contained an LDAP assertion control and the associated filter did not match the contents of the entry`, "null"],
      stale, stale, "ok",
      taken, "ok", taken, taken, gone, gone,
    ]);
  });

  it("checks the revision a DELETE's content holds, and refuses a PUT that both must and must not exist", async () => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const at = { path: "managed/zzemu_pol/one", headers: { "If-None-Match": "*" } };
    expect((await emu.request({ ...at, method: "PUT", body: {} })).status).toBe(201);
    expect((await emu.request({ ...at, method: "DELETE", body: { _rev: "7" } })).status).toBe(412);
    expectEmulationFailure(/^.*both If-Match and If-None-Match.*$/s);
    expect((await emu.request({ ...at, method: "PUT", headers: { "If-None-Match": "*", "If-Match": "*" }, body: { text: "new" } })).status).toBe(501);
  });

  it("keeps the null detail of a failure a hook did not catch", async () => {
    const hooked: ManagedType = { ...pol, name: "zzemu_hook", onCreate: { type: "text/javascript", source: "openidm.create('managed/zzemu_pol', 'one', {});" } as never };
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol, hooked] } }), runner);
    expect((await emu.request({ method: "PUT", path: "managed/zzemu_pol/one", headers: { "If-None-Match": "*" }, body: {} })).status).toBe(201);
    const response = await runner.eval({ engine: "idm", source: `var r; try { openidm.create('managed/zzemu_hook', null, {}); } catch (e) {
      r = [e.javaException.getDetail().isNull(), e.javaException.getCode(), String(e.javaException.getClass().getSimpleName())]; } r;` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    expect(response.value).toEqual([true, 412, "PreconditionFailedException"]);
  });

  it("lets one of several deletes at once win, and tells the others the record is gone", async () => {
    const hooked: ManagedType = { ...pol, onDelete: { type: "text/javascript", source: "openidm.query('managed/zzemu_pol', { _queryFilter: 'true' });" } as never };
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [hooked] } }), runner);
    expect((await emu.request({ method: "PUT", path: "managed/zzemu_pol/one", headers: { "If-None-Match": "*" }, body: {} })).status).toBe(201);
    const source = `var r; try { openidm['delete']('managed/zzemu_pol/one', '0'); r = 'ok'; } catch (e) { r = String(e.javaException.getClass().getName()); } r;`;
    const answers = await Promise.all(Array.from({ length: 4 }, () => runner.eval({ engine: "idm", source }, { onCall: emu.onCall })));
    const gone = "org.forgerock.json.resource.NotFoundException";
    expect(answers.map(({ value }) => value).sort()).toEqual(["ok", gone, gone, gone].sort());
  });

  it("tells a missing record from a taken id by its class, whichever error comes first", async () => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `function caught(f) { try { f(); } catch (e) { return e.javaException; } }
      openidm.create('managed/zzemu_pol', 'taken', {});
      var gone = caught(function () { openidm['delete']('managed/zzemu_pol/one', null); }), taken = caught(function () { openidm.create('managed/zzemu_pol', 'taken', {}); }),
        again = caught(function () { openidm['delete']('managed/zzemu_pol/two', null); });
      [gone.getClass() === again.getClass(), gone.getClass() === taken.getClass(), gone.getClass().isInstance(taken), gone.getClass().getSuperclass() === taken.getClass().getSuperclass(),
        gone.getClass().getSuperclass().isInstance(taken)];` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    expect(response.value).toEqual([true, false, false, true, true]);
  });

  // Object.getOwnPropertyNames and getOwnPropertyDescriptor never reach the view: Rhino refuses them
  // with a TypeError for every Java object, before asking it. The class shim is a plain Scriptable so it
  // gets the same refusal; the old ScriptableObject shim answered an empty list. Neither lists members.
  it.each([
    ["Object.getOwnPropertyNames", "Object.getOwnPropertyNames(e.javaException)"],
    ["Object.getOwnPropertyDescriptor", "Object.getOwnPropertyDescriptor(e.javaException, 'getCode')"],
  ])("%s is Rhino's TypeError for a Java object, not an inventory", async (_name, read) => {
    const emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [pol] } }), runner);
    const response = await runner.eval({ engine: "idm", source: `var out; try { openidm.create('managed/zzemu_pol', null, {text: 5}); } catch (e) {
      try { out = ${read}; out = "answered: " + JSON.stringify(out); } catch (x) { out = String(x); } } out;` }, { onCall: emu.onCall });
    expect(response.error).toBeNull();
    expect(response.value).toBe("TypeError: Expected argument of type object, but instead had type object");
  });
});
