/**
 * The OIDC claims context on the real JVM, compared with live captures. Each
 * probe in test/fixtures/oidc-claims/ ran unchanged on a sandbox tenant
 * (2026-11-10): a password-grant token request, whose id token
 * carries the script's claims, then a userinfo call with the access token,
 * which runs the script again. `<probe>.<engine>.json` holds what AIC
 * answered: the id token's claims, the userinfo body, and the probe's own
 * record from each run (the `aicprobe` claim). `returns.json` holds one-line
 * scripts that pin what AM does with each kind of result. Here the same
 * scripts run in the emulator with a fixture describing that client, user and
 * request, and every observable must agree.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CaseRunError, runCase } from "../../src/bindings/run.ts";
import { expectHarnessFault } from "../../src/harness/emulation-guard.ts";
import { defineCase } from "../../src/case/validate.ts";
import type { Engine, JsonObject } from "../../src/case/types.ts";
import { packageRoot } from "../../src/paths.ts";
import { RhinoRunner } from "../../src/runner.ts";

const dir = join(packageRoot, "test", "fixtures", "oidc-claims");
const script = (probe: string) => readFileSync(join(dir, `${probe}.script.js`), "utf8");

interface Capture {
  http: number;
  idToken: JsonObject | null;
  userinfo: JsonObject | null;
  idTokenProbe: JsonObject | null;
  userinfoProbe: JsonObject | null;
}
const capture = (probe: string, engine: Engine) =>
  JSON.parse(readFileSync(join(dir, `${probe}.${engine}.json`), "utf8")) as Capture;

interface Returned {
  script: string;
  http: number;
  body: JsonObject;
  idToken: JsonObject | null;
  userinfo: JsonObject | null;
}
const RETURNS = JSON.parse(readFileSync(join(dir, "returns.json"), "utf8")) as Record<
  string,
  Partial<Record<Engine, Returned>>
>;

// The sandbox user's id, which AM used as its name and the id token subject.
const SUB = capture("surface", "next-gen").idToken!.sub as string;
const SCOPES = ["openid", "profile", "zzemuc2-probe", "email"];
// Nineteen request headers reached the script at the token endpoint and
// eighteen at userinfo (no body, so no Content-Type). The probes count them
// and read only Content-Type, so the rest are placeholders.
const headers = (count: number, contentType: boolean) => {
  const out: Record<string, string[]> = contentType ? { "Content-Type": ["application/x-www-form-urlencoded"] } : {};
  for (let i = Object.keys(out).length; i < count; i += 1) out[`X-Placeholder-${i}`] = ["v"];
  return out;
};

type Endpoint = "token" | "userinfo";
const given = (engine: Engine, endpoint: Endpoint, claimsLocales: string[] = []) => ({
  engine,
  scriptName: "zzemuC2-oidc-ng",
  identity: { name: SUB, attributes: { mail: ["zzemuc2@example.com"], givenName: ["Zed"] } },
  scopes: SCOPES,
  client: {
    clientId: "zzemuC2-oidc",
    allowedScopes: ["email", "openid", "profile", "zzemuc2-other", "zzemuc2-probe"],
    allowedResponseTypes: ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9"],
  },
  request: endpoint === "token"
    ? {
      params: {
        client_id: ["zzemuC2-oidc"],
        grant_type: ["password"],
        scope: ["openid profile email zzemuc2-probe"],
        username: ["zzemuC2user"],
      },
      headers: headers(19, true),
    }
    : {
      params: {},
      headers: headers(18, false),
      uri: "https://tenant.example.com/am/oauth2/realms/root/realms/alpha/userinfo",
    },
  oidc: { claimsLocales: endpoint === "token" ? claimsLocales : [] },
});

// Claims AM writes into every id token; the rest is what the script returned.
const AM_CLAIMS = new Set(["aud", "azp", "realm", "tokenName", "tokenType"]);
const scriptClaims = (token: JsonObject) =>
  Object.fromEntries(Object.entries(token).filter(([key]) => !AM_CLAIMS.has(key) && key !== "aicprobe"));
const withoutProbe = (body: JsonObject) => Object.fromEntries(Object.entries(body).filter(([key]) => key !== "aicprobe"));

describe("OIDC claims matches the live capture", () => {
  const engine = "next-gen" as const;
  let runner: RhinoRunner;
  beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
  afterAll(async () => { await runner?.close(); }, 30_000);

  const run = (name: string, source: string, endpoint: Endpoint, claimsLocales?: string[]) =>
    runCase(runner, defineCase({
      name: `${name} ${engine} ${endpoint}`,
      context: "OIDC_CLAIMS",
      script: source,
      given: given(engine, endpoint, claimsLocales),
      expect: { allowUndeclared: { oidc: true, logs: true } },
    }));

  // `delete claims.subname` answers false on AIC and keeps the key; a JS
  // object cannot do that while remove() works, so the emulator faults it
  // (tested below) and this comparison runs the probe without that one line.
  const probeSource = (probe: string) =>
    probe === "claimsmap"
      ? script(probe).replace(/^out\.deleteSub = .*\n/m, "")
      : script(probe);
  const dropped = (probe: string) => (probe === "claimsmap" ? ["deleteSub"] : []);

  it.each(["surface", "requested", "claimsmap"])("%s: the probe's record at both endpoints, and the claims", async (probe) => {
    const live = capture(probe, engine);
    expect(live.http).toBe(200);
    for (const endpoint of ["token", "userinfo"] as const) {
      const { effects, verdict } = await run(probe, probeSource(probe), endpoint,
        probe === "requested" ? ["fr-CA", "en"] : []);
      expect(verdict.pass, verdict.summary).toBe(true);
      const oidc = effects.oidc!;
      expect(oidc.refusal).toBeNull();
      const record = JSON.parse(oidc.userinfo.aicprobe as string) as JsonObject;
      const want = { ...(endpoint === "token" ? live.idTokenProbe! : live.userinfoProbe!) };
      for (const key of dropped(probe)) delete want[key];
      expect(record, endpoint).toEqual(want);
      if (endpoint === "token") {
        expect(scriptClaims(oidc.idToken)).toEqual(scriptClaims(live.idToken!));
      } else {
        expect(withoutProbe(oidc.userinfo)).toEqual(withoutProbe(live.userinfo!));
      }
    }
  }, 60_000);

  it.each(["values", "sideeffect"])("%s: the userinfo body and the id token's script claims", async (probe) => {
    const live = capture(probe, engine);
    const { effects } = await run(probe, script(probe), "token");
    expect(effects.oidc!.userinfo).toEqual(live.userinfo);
    expect(scriptClaims(effects.oidc!.idToken)).toEqual(scriptClaims(live.idToken!));
  }, 60_000);

  const returns = Object.entries(RETURNS).filter(([, byEngine]) => byEngine[engine] !== undefined);
  it.each(returns)("returns.json %s", async (name, byEngine) => {
    const live = byEngine[engine]!;
    if (live.http === 200) {
      const { effects } = await run(name, live.script, "token");
      expect(effects.oidc!.refusal).toBeNull();
      expect(effects.oidc!.userinfo).toEqual(live.userinfo);
      expect(scriptClaims(effects.oidc!.idToken)).toEqual(scriptClaims(live.idToken!));
      return;
    }
    expect(live.http).toBe(500);
    const description = live.body.error_description as string;
    if (description === "Error running OIDC claims plugin" && /throw /.test(live.script)) {
      // An uncaught throw fails the run, as AM fails the token request.
      await expect(run(name, live.script, "token")).rejects.toThrow(CaseRunError);
      return;
    }
    const { effects } = await run(name, live.script, "token");
    expect(effects.oidc!.refusal).toBe(description);
    expect(effects.oidc!.returned).toBe("none");
  }, 60_000);

  it.each([
    ["delete on the claims map", "claims.subname", `delete claims.subname; ({ values: { a: "b" } });`],
    ["a value for a claim AM writes for some requests", "result.values.acr", `({ values: { acr: "9" } });`],
    ["two claims AM refuses, in an order nobody measured,", "result.values", `({ values: { sub: "", nbf: "bad" } });`],
  ])("%s is a named fault, not a silent removal", async (_name, what, script) => {
    expectHarnessFault(`oidc-claims-unmeasured/${what}`);
    const error = await run("fault", script, "token").then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(CaseRunError);
    const ids = ((error as CaseRunError).response.emulation?.faults ?? []).map((f) => f.id);
    expect(ids).toContain(`oidc-claims-unmeasured/${what}`);
  }, 60_000);

  const claimsReturn = (probe: string) => `({ values: { probe: ${probe} } });`;

  // A list is a real Java list at every size, so an empty one answers as Java does.
  const answers = async (name: string, probe: string, userinfo: { probe: string | boolean }, given: Record<string, unknown> = { scopes: [] }) => {
    const { effects, verdict } = await runCase(runner, defineCase({
      name: `${name} ${engine}`,
      context: "OIDC_CLAIMS",
      script: claimsReturn(probe),
      given: { engine, ...given },
      expect: { oidc: { userinfo } },
    }));
    expect(verdict.pass, verdict.summary).toBe(true);
    expect(effects.oidc!.userinfo).toEqual(userinfo);
  };

  it("a size-zero request value has length 0", async () => {
    await answers("empty request", "String(requestProperties.requestParams.x.length)", { probe: "0" }, { request: { params: { x: [] } } });
  }, 60_000);

  it("r10 P2-1 an empty claimsLocales list still answers length and String", async () => {
    const { effects, verdict } = await runCase(runner, defineCase({
      name: `r10 claims locales ${engine}`,
      context: "OIDC_CLAIMS",
      script: claimsReturn("claimsLocales.length + \"|\" + String(claimsLocales)"),
      given: { engine },
      expect: { oidc: { userinfo: { probe: "0|[]" } } },
    }));
    expect(verdict.pass, verdict.summary).toBe(true);
    expect(effects.oidc!.userinfo).toEqual({ probe: "0|[]" });
  }, 60_000);

  it("an empty scopes list renders [] and has length 0", async () => {
    await answers("empty scopes", "String(scopes) + \"|\" + scopes.length", { probe: "[]|0" });
  }, 60_000);

  it("r11 an empty missing-attribute list still answers length and String", async () => {
    const { effects, verdict } = await runCase(runner, defineCase({
      name: `r11 missing attribute ${engine}`,
      context: "OIDC_CLAIMS",
      script: claimsReturn("(function () { var v = identity.getAttributeValues(\"zzNoSuchAttr\"); return v.length + \"|\" + String(v); })()"),
      given: { engine },
      expect: { oidc: { userinfo: { probe: "0|[]" } } },
    }));
    expect(verdict.pass, verdict.summary).toBe(true);
    expect(effects.oidc!.userinfo).toEqual({ probe: "0|[]" });
  }, 60_000);

  it("r11 an empty redirect-URI list still answers length and String", async () => {
    const { effects, verdict } = await runCase(runner, defineCase({
      name: `r11 redirect ${engine}`,
      context: "OIDC_CLAIMS",
      script: claimsReturn("clientProperties.redirectUris.length + \"|\" + String(clientProperties.redirectUris)"),
      given: { engine },
      expect: { oidc: { userinfo: { probe: "0|[]" } } },
    }));
    expect(verdict.pass, verdict.summary).toBe(true);
    expect(effects.oidc!.userinfo).toEqual({ probe: "0|[]" });
  }, 60_000);


  it("an empty scopes list: toArray() has length 0, contains() is false", async () => {
    await answers("empty toArray length", "String(scopes.toArray().length)", { probe: "0" });
    await answers("empty contains", "scopes.contains(\"read\")", { probe: false });
  }, 60_000);
});

/** Measured on next-gen scripts, 2027-01-01 (identity) and 2026-12-27 (session). */
describe("OIDC claims scripts that write", () => {
  let runner: RhinoRunner;
  beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
  afterAll(async () => { await runner?.close(); }, 30_000);
  const run = (script: string, given: Record<string, unknown>, expected: Record<string, unknown>) =>
    runCase(runner, defineCase({
      name: "writes", context: "OIDC_CLAIMS", script,
      given: { engine: "next-gen", ...given }, expect: expected,
    } as never));
  const faults = async (script: string, given: Record<string, unknown>) => {
    const error = await run(script, given, {}).then(() => null, (e: unknown) => e);
    return ((error as CaseRunError).response.emulation?.faults ?? []).map((f) => f.id);
  };
  const identity = { name: "user-1", attributes: { mail: ["a@example.com"], description: ["old"] } };

  it("identity.store() persists what setAttribute and addAttribute hold, and only then", async () => {
    const { verdict } = await run(`
      var read = function (name) { return String(identity.getAttributeValues(name)); };
      var seen = [];
      seen.push(typeof identity.setAttribute("description", ["new"]), read("description"));
      seen.push(typeof identity.addAttribute("street", "s" + seen.length), read("street"));
      seen.push(typeof identity.store(), read("description"), read("street"));
      identity.store();
      identity.setAttribute("description", []);
      identity.store();
      seen.push(read("description"));
      ({ values: { seen: seen.join("|") } });`, { identity }, {
      oidc: { userinfo: { seen: "undefined|[old]|undefined|[]|undefined|[new]|[s2]|[]" } },
      identityWrites: [
        { identity: "user-1", attribute: "description", values: ["new"] },
        { identity: "user-1", attribute: "street", values: ["s2"] },
        { identity: "user-1", attribute: "description", values: [] },
      ],
    });
    expect(verdict.pass, verdict.summary).toBe(true);
  }, 60_000);

  it.each<[string, string, number]>([
    ["displayName", '["a", "b"]', 65], ["fr-attr-str1", '["a", "b"]', 65], ["fr-attr-int1", '["abc"]', 21], ["fr-idm-custom-attrs", '["{", "{"]', 21],
    ["sn", "[]", 65], ["cn", "[]", 65],
  ])("identity.store() of %s %s throws as the directory refuses it, and writes nothing", async (name, values, code) => {
    const attributes = { ...identity.attributes, sn: ["S"], [name]: ["was"] };
    const { verdict } = await run(`
      var said = "";
      identity.setAttribute("description", ["new"]);
      identity.setAttribute("${name}", ${values});
      try { identity.store(); } catch (e) { said = String(e).replace(/^.*errorcode=/, ""); }
      ({ values: { said: said, left: String(identity.getAttributeValues("description")) + identity.getAttributeValues("${name}") } });`,
    { identity: { ...identity, attributes } }, { oidc: { userinfo: { said: String(code), left: "[old][was]" } } });
    expect(verdict.pass, verdict.summary).toBe(true);
  }, 60_000);

  it("identity.store() clears no inetUserStatus, and error 21 on two attributes is one error", async () => {
    const { verdict } = await run(`
      var said = [], store = function () { try { identity.store(); } catch (e) { said.push(String(e).replace(/^.*errorcode=/, "")); } };
      identity.setAttribute("inetUserStatus", []); store();
      identity.setAttribute("inetUserStatus", ["Active"]);
      identity.setAttribute("fr-attr-int1", ["abc"]); identity.setAttribute("fr-idm-custom-attrs", ["{", "{"]); store();
      ({ values: { said: said.join("|") } });`, { identity }, { oidc: { userinfo: { said: "InternalError: null|21" } } });
    expect(verdict.pass, verdict.summary).toBe(true);
  }, 60_000);

  it("fails a case that does not declare a stored write", async () => {
    const { verdict } = await run(`identity.setAttribute("description", ["x"]); identity.store(); ({ values: {} });`, { identity }, {});
    expect(verdict.mismatches.map((m) => m.channel)).toEqual(["identityWrites"]);
  }, 60_000);

  it.each([
    ["identity.addAttribute()", `identity.addAttribute("mail", "b@example.com");`],
    ["identity.setAttribute()", `identity.setAttribute("frUnindexedString1", ["x"]);`],
    ["identity.store()", `identity.setAttribute("cn", ["a", "b"]); identity.store();`],
    ["identity.store()", `identity.setAttribute("fr-attr-int1", ["042"]); identity.store();`],
    ["identity.store()", `identity.setAttribute("fr-attr-int1", ["x"]); identity.setAttribute("fr-attr-str1", ["a", "b"]); try { identity.store(); } catch (e) {}`],
    ...["zzNoSuch", "userPassword", "fr-idm-kbaInfo", "fr-attr-str999", "fr-idm-zzNoSuch"].map((name): [string, string] => ["identity.store()", `identity.setAttribute("${name}", ["v"]); try { identity.store(); } catch (e) {}`]),
  ])("%s faults where AIC's answer is not known: %s", async (what, script) => {
    expectHarnessFault(`oidc-claims-unmeasured/${what}`);
    expect(await faults(`${script} ({ values: {} });`, { identity })).toContain(`oidc-claims-unmeasured/${what}`);
  }, 60_000);

  it("faults on a userPassword write even when the case seeds the attribute", async () => {
    const id = "oidc-claims-unmeasured/identity.store()";
    expectHarnessFault(id);
    expect(await faults(`identity.setAttribute("userPassword", ["v"]); identity.store(); ({ values: {} });`,
      { identity: { ...identity, attributes: { userPassword: [] } } })).toContain(id);
  }, 60_000);

  it("seeds the session of a code exchange", async () => {
    const { verdict } = await run(`
      var was = [typeof session, session.getProperty("tier"), session.getProperty("zz"), String(requestProperties.requestParams.grant_type)];
      session.setProperty("tier", "silver");
      session.setProperty("AuthLevel", 7);
      ({ values: { was: was.join("|"), now: session.getProperty("tier") } });`,
    { oidc: { sessionProperties: { tier: "gold", UserId: "user-1" } } }, {
      oidc: { userinfo: { was: "object|gold||[authorization_code]", now: "silver" } },
      sessionProperties: { changed: { tier: "silver" }, added: { AuthLevel: "7" } },
    });
    expect(verdict.pass, verdict.summary).toBe(true);
  }, 60_000);

  it("has no session on another grant, and faults on a property only AM knows", async () => {
    const none = await run(`({ values: { s: typeof session } });`, {}, { oidc: { userinfo: { s: "undefined" } } });
    expect(none.verdict.pass, none.verdict.summary).toBe(true);
    const userinfo = { params: { grant_type: ["authorization_code"] }, uri: "https://am.example.com/am/oauth2/alpha/userinfo?redirect=/access_token" };
    const there = await run(`({ values: { s: typeof session } });`, { request: userinfo }, { oidc: { userinfo: { s: "undefined" } } });
    expect(there.verdict.pass, there.verdict.summary).toBe(true);
    const two = await run(`({ values: { s: typeof session } });`, { request: { params: { grant_type: ["authorization_code", "password"] } } }, { oidc: { userinfo: { s: "undefined" } } });
    expect(two.verdict.pass, two.verdict.summary).toBe(true);
    const code = { request: { params: { grant_type: ["authorization_code"] } } };
    for (const [given, name] of [[{ oidc: { sessionProperties: {} } }, "UserId"], [code, "tier"]] as const) {
      const id = `oidc-claims-unmeasured/session.getProperty("${name}")`;
      expectHarnessFault(id);
      expect(await faults(`session.getProperty("${name}"); ({ values: {} });`, given)).toContain(id);
    }
  }, 60_000);
});

describe("one JVM running OIDC claims cases between other contexts' cases", () => {
  let runner: RhinoRunner;
  beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
  afterAll(async () => { await runner?.close(); }, 30_000);

  // Everything the OIDC seed binds, deletes, rebinds or installs.
  const surface = "JSON.stringify([typeof openidm, typeof logger.info, typeof logger.message, typeof logger.getName, "
    + "typeof claims, typeof session, typeof requestedClaims, typeof claimObjects, typeof sharedState, "
    + "typeof nodeState, typeof org.forgerock.oauth2, String(org.forgerock.oauth2)])";
  const nodeProbe = async () => {
    const { effects } = await runCase(runner, defineCase({
      name: "isolation decision node",
      script: `nodeState.putShared("out", ${surface}); action.goTo("true");`,
      expect: { outcome: "true", allowUndeclared: { sharedState: true } },
    }));
    return effects.sharedState.final.out;
  };
  const oidcCase = () => runCase(runner, defineCase({
    name: "isolation oidc",
    context: "OIDC_CLAIMS",
    script: `({ values: { a: "b" } });`,
    expect: { oidc: { userinfo: { a: "b" } } },
  }));

  it("leaves a decision node exactly as a fresh runner sees it", async () => {
    const before = await nodeProbe();
    await oidcCase();
    expect(await nodeProbe()).toBe(before);
  }, 60_000);
});
