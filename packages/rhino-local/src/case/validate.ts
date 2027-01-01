import { normaliseIdentitySeeds, parseIdentityDates } from "./identity.ts";
import { CaseValidationError, validationFaultId } from "./validation-fault.ts";
import { loadContext } from "../load.ts";
import { bindingsJsonPath } from "../paths.ts";
import { recordTiming } from "../timing.ts";
import {
  ALLOW_UNDECLARED_CHANNELS,
  CASE_KEYS,
  ENGINES,
  EXPECT_KEYS,
  GIVEN_BINDING_SEEDS,
  GIVEN_KEYS,
  LOG_LEVELS,
  OPENIDM_METHODS,
  STATE_DIFF_KEYS,
} from "./types.ts";
import type {
  AllowUndeclared,
  AllowUndeclaredChannel,
  CallbackExpect,
  Case,
  CaseInit,
  AccessTokenCaseInit,
  OidcClaimsCaseInit,
  SocialIdpCaseInit,
  ConfigProviderCaseInit,
  ValidateScopeCaseInit,
  MayActCaseInit,
  NameIdCaseInit,
  LibraryCaseInit,
  Engine,
  Expect,
  ExpectedObject,
  ExpectedValue,
  Given,
  HttpExpect,
  IdentityAttributeMapping,
  IdentityWriteExpect,
  HttpMatch,
  HttpReply,
  HttpStub,
  JsonObject,
  JsonValue,
  LogExpect,
  LogLevel,
  OpenidmActionStub,
  OpenidmExpect,
  OpenidmFailureStub,
  OpenidmMethod,
  Pattern,
  ScriptContext,
  StateDiff,
} from "./types.ts";
import {
  CONTEXTS,
  checkContextKeys,
  parseAccessTokenExpect,
  parseAccessTokenSeed,
  parseMayActAccessTokenSeed,
  parseClientSeed,
  parseContext,
  parseIdentitySeed,
  parseOidcClaimsExpect,
  parseOidcClaimsSeed,
  parseSocialIdpExpect,
  parseConfigProviderExpect,
  parseValidateScopeExpect,
  parseValidateScopeSeed,
  parseMayActExpect,
  parseNameIdExpect,
  parseNameIdSeed,
  checkNameIdIdentity,
  parseLibraryExpect,
  parseLibrarySeed,
  parseSocialIdpSeed,
  checkSocialHook,
  parseTokenRequestSeed,
  scopeSet,
} from "./context.ts";
import { assertDenseArray, defineOwn, isPlainObject, isStandardSchema, parseCallbackEffect, parseJsonObject, parseJsonValue, parseStringMap, unknownKeyError } from "./util.ts";

const GIVEN_BINDING_SEED_SET: ReadonlySet<string> = new Set(GIVEN_BINDING_SEEDS);
const OPENIDM_METHOD_SET: ReadonlySet<string> = new Set(OPENIDM_METHODS);
const LOG_LEVEL_SET: ReadonlySet<string> = new Set(LOG_LEVELS);
const ENGINE_SET: ReadonlySet<string> = new Set(ENGINES);
const ALLOW_UNDECLARED_SET: ReadonlySet<string> = new Set(
  ALLOW_UNDECLARED_CHANNELS
);

let cachedBindingNames: ReadonlySet<string> | undefined;

function knownBindingNames(): ReadonlySet<string> {
  if (cachedBindingNames === undefined) {
    cachedBindingNames = new Set(
      loadContext(bindingsJsonPath).bindings.map((binding) => binding.name)
    );
  }
  return cachedBindingNames;
}

/** Typed entry point for case authors. */
export function defineCase(
  input:
    | CaseInit
    | AccessTokenCaseInit
    | OidcClaimsCaseInit
    | SocialIdpCaseInit
    | ConfigProviderCaseInit
    | ValidateScopeCaseInit
    | MayActCaseInit
    | NameIdCaseInit
    | LibraryCaseInit
): Case {
  return validateCase(input);
}

/**
 * A validation refusal never reaches a JVM, so it has no timing row unless
 * this writes one. `defineCase` and `runCase` both arrive here, and this is
 * the only writer, so one refusal is one row. `--share` hashes `sourceName`;
 * `faultIds` stays literal.
 */
function recordValidationRefusal(input: unknown, error: CaseValidationError): void {
  const sourceName = isPlainObject(input) && typeof input.name === "string" && input.name !== "" ? input.name : "case";
  recordTiming({
    type: "job",
    sourceName,
    outcome: "protocol_error",
    emulationFault: true,
    faultIds: [error.faultId],
  });
}

/**
 * Runtime validation. Dynamic cases (and typos TypeScript never sees) must
 * fail here rather than assert nothing. A refusal throws
 * {@link CaseValidationError}: the message is the detailed one, and `name`
 * carries a stable fault id for the tally.
 */
export function validateCase(input: unknown): Case {
  try {
    return checkCase(input);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const refusal = error instanceof CaseValidationError
      ? error
      : new CaseValidationError(validationFaultId(error.message), error.message);
    recordValidationRefusal(input, refusal);
    throw refusal;
  }
}

function checkCase(input: unknown): Case {
  if (!isPlainObject(input)) {
    throw new Error("rhino-local: case is not an object");
  }
  rejectUnknownKeys("case", input, CASE_KEYS);
  // First, so a legacy case is refused for the removal and not for whichever
  // legacy-shaped key happens to be checked next.
  if (isPlainObject(input.given) && input.given.engine === "legacy") {
    throw new Error(`rhino-local: case.given.engine "legacy": ${LEGACY_ENGINE_REMOVED}`);
  }
  const name = parseNonEmptyString(input.name, "case.name");
  const script = parseNonEmptyString(input.script, "case.script");
  const context = parseContext(input.context, "case.context");
  const declaration = CONTEXTS[context];
  if (isPlainObject(input.given)) {
    checkContextKeys(context, "given", Object.keys(input.given), "case.given");
  }
  const given =
    input.given === undefined ? {} : parseGiven(input.given, "case.given", context);
  checkSocialHook(context, given, "case.given");
  if (!("expect" in input)) {
    throw new Error("rhino-local: case.expect is required");
  }
  if (isPlainObject(input.expect)) {
    checkContextKeys(context, "expect", Object.keys(input.expect), "case.expect");
    if (isPlainObject(input.expect.allowUndeclared)) {
      checkContextKeys(context, "allowUndeclared", Object.keys(input.expect.allowUndeclared), "case.expect.allowUndeclared");
    }
  }
  const expect = parseExpect(input.expect, "case.expect", declaration.hasOutcome);
  const kase: Case = { name, script, given, expect };
  if (input.context !== undefined) {
    kase.context = context;
  }
  if (input.outcomes !== undefined) {
    if (!declaration.hasOutcome) {
      throw new Error(`rhino-local: case.outcomes is not accepted in context ${context}; it decides no outcome`);
    }
    kase.outcomes = parseOutcomes(input.outcomes, "case.outcomes", expect.outcome);
  }
  return kase;
}

/**
 * The declared outcome vocabulary. Empty is rejected rather than treated as
 * "no opinion" — `outcomes: []` reads like a deliberate statement and would
 * otherwise silently disable the check it was written to request.
 */
function parseOutcomes(
  raw: unknown,
  path: string,
  expected: string | null
): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`rhino-local: ${path} must be an array of strings`);
  }
  if (raw.length === 0) {
    throw new Error(
      `rhino-local: ${path} must not be empty; omit the key entirely to decline to declare`
    );
  }
  const seen = new Set<string>();
  for (const [index, value] of raw.entries()) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`rhino-local: ${path}[${index}] must be a non-empty string`);
    }
    if (seen.has(value)) {
      throw new Error(`rhino-local: ${path} lists ${JSON.stringify(value)} twice`);
    }
    seen.add(value);
  }
  // A suspended pass reaches no outcome, so it cannot be checked against the
  // vocabulary — and the vocabulary still matters, because the wrapper journey
  // has to declare every outcome the LATER passes may produce.
  if (expected !== null && !seen.has(expected)) {
    throw new Error(
      `rhino-local: case.expect.outcome ${JSON.stringify(expected)} is not in ${path} [${raw.join(", ")}] — the case expects an outcome the script is not declared to produce`
    );
  }
  return raw.slice() as readonly string[];
}

function parseGiven(raw: unknown, path: string, context: ScriptContext): Given {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, GIVEN_KEYS);
  const given: Given = {};
  assignJsonObject(given, "sharedState", raw.sharedState, `${path}.sharedState`);
  assignJsonObject(given, "registeredObjectAttributes", raw.registeredObjectAttributes, `${path}.registeredObjectAttributes`);
  if (given.registeredObjectAttributes !== undefined &&
      Object.prototype.hasOwnProperty.call(given.sharedState ?? {}, "objectAttributes")) {
    throw new Error(`rhino-local: ${path}.registeredObjectAttributes collides with sharedState.objectAttributes; use one seed path`);
  }
  assignJsonObject(
    given,
    "transientState",
    raw.transientState,
    `${path}.transientState`
  );
  assignJsonObject(given, "secureState", raw.secureState, `${path}.secureState`);
  assignString(given, "realm", raw.realm, `${path}.realm`);
  assignString(given, "scriptName", raw.scriptName, `${path}.scriptName`);
  assignString(given, "loggerScriptId", raw.loggerScriptId, `${path}.loggerScriptId`);
  assignString(given, "cookieName", raw.cookieName, `${path}.cookieName`);
  if (raw.resumedFromSuspend !== undefined) {
    if (typeof raw.resumedFromSuspend !== "boolean") {
      throw new Error(`rhino-local: ${path}.resumedFromSuspend must be a boolean`);
    }
    given.resumedFromSuspend = raw.resumedFromSuspend;
  }
  assignStringArrayMap(
    given,
    "requestHeaders",
    raw.requestHeaders,
    `${path}.requestHeaders`
  );
  assignStringArrayMap(
    given,
    "requestParameters",
    raw.requestParameters,
    `${path}.requestParameters`
  );
  assignStringMap(
    given,
    "requestCookies",
    raw.requestCookies,
    `${path}.requestCookies`
  );
  assignJsonObject(given, "locales", raw.locales, `${path}.locales`);
  // String->String, because that is what AM stores: every value in the measured
  // 23-key session was a string, `AuthLevel: "0"` included.
  assignStringMap(
    given,
    "existingSession",
    raw.existingSession,
    `${path}.existingSession`
  );
  if (raw.esv !== undefined) {
    if (raw.esv === null || typeof raw.esv !== "object" || Array.isArray(raw.esv)) {
      throw new Error(`rhino-local: ${path}.esv must be an object`);
    }
    given.esv = {};
    for (const [name, value] of Object.entries(raw.esv)) {
      if (value !== null && typeof value !== "string") {
        throw new Error(`rhino-local: ${path}.esv.${name} must be a string or null`);
      }
      given.esv[name] = value;
    }
  }
  if (raw.esvUndeclared !== undefined) {
    if (raw.esvUndeclared !== "error" && raw.esvUndeclared !== "absent") {
      throw new Error(`rhino-local: ${path}.esvUndeclared must be "error" or "absent"`);
    }
    given.esvUndeclared = raw.esvUndeclared;
  }
  assignStringMap(given, "secrets", raw.secrets, `${path}.secrets`);
  assignStringMap(given, "libraries", raw.libraries, `${path}.libraries`);
  if (raw.callbacks !== undefined) {
    given.callbacks = parseArray(
      raw.callbacks,
      `${path}.callbacks`,
      parseCallbackEffect
    );
  }
  if (raw.managed !== undefined) {
    given.managed = parseManaged(raw.managed, `${path}.managed`);
  }
  if (raw.http !== undefined) {
    given.http = parseArray(raw.http, `${path}.http`, parseHttpStub);
  }
  if (raw.openidmActions !== undefined) {
    given.openidmActions = parseArray(raw.openidmActions, `${path}.openidmActions`, parseOpenidmActionStub);
  }
  if (raw.openidmFailures !== undefined) {
    given.openidmFailures = parseArray(raw.openidmFailures, `${path}.openidmFailures`, parseOpenidmFailureStub);
  }
  if (raw.identityCustomAttrs !== undefined) {
    given.identityCustomAttrs = raw.identityCustomAttrs as Record<string, string[]>;
  }
  if (raw.identityCustomAttrsOwnedKeys !== undefined) {
    given.identityCustomAttrsOwnedKeys = raw.identityCustomAttrsOwnedKeys as Record<string, string[]>;
  }
  if (raw.identityDates !== undefined) {
    given.identityDates = parseIdentityDates(raw.identityDates, `${path}.identityDates`);
  }
  if (raw.openidmPriorCalls !== undefined) {
    given.openidmPriorCalls = parseCallCounts(raw.openidmPriorCalls, `${path}.openidmPriorCalls`);
  }
  if (raw.bindingOverrides !== undefined) {
    given.bindingOverrides = parseBindingOverrides(raw.bindingOverrides, `${path}.bindingOverrides`);
  }
  if (raw.identityAttributes !== undefined) {
    given.identityAttributes = parseIdentityAttributes(raw.identityAttributes, `${path}.identityAttributes`);
  }
  if (raw.engine !== undefined) {
    given.engine = parseEngine(raw.engine, `${path}.engine`);
  }
  if (raw.bindings !== undefined) {
    given.bindings = parseBindings(raw.bindings, `${path}.bindings`);
  }
  if (raw.accessToken !== undefined) {
    given.accessToken = context === "OAUTH2_MAY_ACT"
      ? parseMayActAccessTokenSeed(raw.accessToken, `${path}.accessToken`)
      : parseAccessTokenSeed(raw.accessToken, `${path}.accessToken`);
  }
  if (raw.identity !== undefined) {
    given.identity = parseIdentitySeed(raw.identity, `${path}.identity`);
  }
  if (raw.nameId !== undefined) {
    given.nameId = parseNameIdSeed(raw.nameId, `${path}.nameId`);
  }
  if (context === "SAML2_NAMEID_MAPPER") {
    checkNameIdIdentity(given.identity, `${path}.identity`);
  }
  if (raw.client !== undefined) {
    given.client = parseClientSeed(raw.client, `${path}.client`);
  }
  if (raw.scopes !== undefined) {
    // A set, like every expected scope: the may-act verdict compares the
    // granted scope against this seed as a set, which a repeat would defeat.
    given.scopes = scopeSet(raw.scopes, `${path}.scopes`);
  }
  if (raw.request !== undefined) {
    given.request = parseTokenRequestSeed(raw.request, `${path}.request`);
  }
  const grant = given.request?.params?.grant_type;
  const codeExchange = (given.request?.uri === undefined || /^[^?#]*\/access_token([?#]|$)/.test(given.request.uri)) &&
    (given.request?.params === undefined || grant?.length === 1 && grant[0] === "authorization_code");
  if (given.accessToken?.sessionProperties && !codeExchange)
    throw new Error(
      `rhino-local: ${path}.accessToken.sessionProperties needs ${path}.request, if given, to be a code exchange: params.grant_type ["authorization_code"] and a uri that ends in /access_token`
    );
  if (context === "OAUTH2_MAY_ACT") {
    if (grant !== undefined && (grant.length !== 1 || grant[0] !== "client_credentials")) {
      throw new Error(
        `rhino-local: ${path}.request.params.grant_type must be ["client_credentials"] until another grant is measured`
      );
    }
  }
  if (raw.oidc !== undefined) {
    given.oidc = parseOidcClaimsSeed(raw.oidc, `${path}.oidc`);
    if (given.oidc.sessionProperties && !codeExchange)
      throw new Error(
        `rhino-local: ${path}.oidc.sessionProperties needs ${path}.request.params.grant_type to be ["authorization_code"] and ${path}.request.uri, if given, to end in /access_token; no other request's script has session`
      );
  }
  if (raw.socialIdp !== undefined) {
    given.socialIdp = parseSocialIdpSeed(raw.socialIdp, `${path}.socialIdp`);
  }
  if (raw.validateScope !== undefined) {
    given.validateScope = parseValidateScopeSeed(raw.validateScope, `${path}.validateScope`);
  }
  if (raw.library !== undefined) {
    given.library = parseLibrarySeed(raw.library, `${path}.library`);
  }
  if (context === "LIBRARY" && given.library === undefined) {
    throw new Error(`rhino-local: ${path}.library is required in context LIBRARY`);
  }
  return normaliseIdentitySeeds(given);
}

function parseExpect(raw: unknown, path: string, hasOutcome = true): Expect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, EXPECT_KEYS);
  if (!hasOutcome) {
    // A context with no outcome is judged as "no outcome reached", which the
    // script cannot change: the outcome bindings are not installed there.
    if (raw.outcome !== undefined && raw.outcome !== null) {
      throw new Error(`rhino-local: ${path}.outcome is not accepted in this script context; it decides no outcome`);
    }
    return parseExpectBody(raw, path, { outcome: null });
  }
  if (!("outcome" in raw)) {
    throw new Error(
      `rhino-local: ${path}.outcome is required (use "true" when the script returns via action.goTo)`
    );
  }
  if (raw.outcome !== null && typeof raw.outcome !== "string") {
    throw new Error(
      `rhino-local: ${path}.outcome must be a string, or null for a pass that suspends with callbacks`
    );
  }
  return parseExpectBody(raw, path, { outcome: raw.outcome });
}

function parseExpectBody(raw: Record<string, unknown>, path: string, expect: Expect): Expect {
  if (raw.sharedState !== undefined) {
    expect.sharedState = parseStateDiff(raw.sharedState, `${path}.sharedState`);
  }
  if (raw.transientState !== undefined) {
    expect.transientState = parseStateDiff(
      raw.transientState,
      `${path}.transientState`
    );
  }
  if (raw.secureState !== undefined) {
    expect.secureState = parseStateDiff(raw.secureState, `${path}.secureState`);
  }
  if (raw.sessionProperties !== undefined) {
    expect.sessionProperties = parseStateDiff(raw.sessionProperties, `${path}.sessionProperties`);
  }
  if (raw.callbacks !== undefined) {
    expect.callbacks = parseArray(
      raw.callbacks,
      `${path}.callbacks`,
      parseCallbackExpect
    );
  }
  if (raw.openidm !== undefined) {
    expect.openidm = parseArray(raw.openidm, `${path}.openidm`, parseOpenidmExpect);
  }
  if (raw.http !== undefined) {
    expect.http = parseArray(raw.http, `${path}.http`, parseHttpExpect);
  }
  if (raw.logs !== undefined) {
    expect.logs = parseArray(raw.logs, `${path}.logs`, parseLogExpect);
  }
  if (raw.identityWrites !== undefined) {
    expect.identityWrites = parseArray(raw.identityWrites, `${path}.identityWrites`, parseIdentityWriteExpect);
  }
  if (raw.allowUndeclared !== undefined) {
    expect.allowUndeclared = parseAllowUndeclared(
      raw.allowUndeclared,
      `${path}.allowUndeclared`
    );
  }
  if (raw.accessToken !== undefined) {
    expect.accessToken = parseAccessTokenExpect(raw.accessToken, `${path}.accessToken`, {
      stateDiff: parseStateDiff,
      expectedValue: parseExpectedValue,
    });
  }
  if (raw.oidc !== undefined) {
    expect.oidc = parseOidcClaimsExpect(raw.oidc, `${path}.oidc`, parseExpectedValue);
  }
  if (raw.socialIdp !== undefined) {
    expect.socialIdp = parseSocialIdpExpect(raw.socialIdp, `${path}.socialIdp`, parseExpectedValue);
  }
  if (raw.configProvider !== undefined) {
    expect.configProvider = parseConfigProviderExpect(raw.configProvider, `${path}.configProvider`, parseExpectedValue);
  }
  if (raw.validateScope !== undefined) {
    expect.validateScope = parseValidateScopeExpect(raw.validateScope, `${path}.validateScope`);
  }
  if (raw.mayAct !== undefined) {
    expect.mayAct = parseMayActExpect(raw.mayAct, `${path}.mayAct`);
  }
  if (raw.nameId !== undefined) {
    expect.nameId = parseNameIdExpect(raw.nameId, `${path}.nameId`);
  }
  if (raw.returns !== undefined) {
    expect.returns = parseLibraryExpect(raw.returns, `${path}.returns`);
  }
  return expect;
}

function parseStateDiff(raw: unknown, path: string): StateDiff {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, STATE_DIFF_KEYS);
  const diff: StateDiff = {};
  assignExpectedObject(diff, "added", raw.added, `${path}.added`);
  assignExpectedObject(diff, "changed", raw.changed, `${path}.changed`);
  if (raw.removed !== undefined) {
    if (!Array.isArray(raw.removed) || raw.removed.some((key) => typeof key !== "string")) {
      throw new Error(`rhino-local: ${path}.removed must be an array of strings`);
    }
    assertDenseArray(raw.removed, `${path}.removed`);
    diff.removed = raw.removed.slice();
  }
  return diff;
}

/** All reply/failure channels report malformed stub fields in the same shape. */
function parseStub(raw: unknown, path: string): { match: Record<string, unknown>; reply: Record<string, unknown> } {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, ["match", "reply"]);
  const fields: Record<string, Record<string, unknown>> = {};
  for (const key of ["match", "reply"]) {
    if (raw[key] === undefined) {
      throw new Error(`rhino-local: ${path}.${key} is required`);
    }
    if (!isPlainObject(raw[key])) {
      throw new Error(`rhino-local: ${path}.${key} is not an object`);
    }
    fields[key] = raw[key];
  }
  return { match: fields.match as Record<string, unknown>, reply: fields.reply as Record<string, unknown> };
}

function parseRequiredPattern(raw: unknown, path: string): Pattern {
  if (raw === undefined) {
    throw new Error(`rhino-local: ${path} is required`);
  }
  return parsePattern(raw, path);
}

function parseHttpStub(raw: unknown, path: string): HttpStub {
  const stub = parseStub(raw, path);
  return {
    match: parseHttpMatch(stub.match, `${path}.match`),
    reply: parseHttpReply(stub.reply, `${path}.reply`),
  };
}

function parseOpenidmActionStub(raw: unknown, path: string): OpenidmActionStub {
  const stub = parseStub(raw, path);
  rejectUnknownKeys(`${path}.match`, stub.match, ["resource", "action"]);
  rejectUnknownKeys(`${path}.reply`, stub.reply, ["body"]);
  if (typeof stub.match.action !== "string") {
    throw new Error(`rhino-local: ${path}.match.action must be a string`);
  }
  if (stub.reply.body === undefined) {
    throw new Error(`rhino-local: ${path}.reply.body is required`);
  }
  return {
    match: {
      resource: parseRequiredPattern(stub.match.resource, `${path}.match.resource`),
      action: stub.match.action,
    },
    reply: { body: parseJsonValue(stub.reply.body, `${path}.reply.body`) },
  };
}

function parseCallCounts(raw: unknown, path: string): Record<string, number> {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Number.isInteger(value) || (value as number) < 0) {
      throw new Error(`rhino-local: ${path}.${key} must be a non-negative integer`);
    }
    counts[key] = value as number;
  }
  return counts;
}

function parseOpenidmFailureStub(raw: unknown, path: string): OpenidmFailureStub {
  const stub = parseStub(raw, path);
  rejectUnknownKeys(`${path}.match`, stub.match, ["method", "resource", "ordinal"]);
  rejectUnknownKeys(`${path}.reply`, stub.reply, ["code", "detail", "message"]);
  if (!Number.isInteger(stub.match.ordinal) || (stub.match.ordinal as number) < 1) {
    throw new Error(`rhino-local: ${path}.match.ordinal must be a positive integer`);
  }
  if (!Number.isInteger(stub.reply.code) || (stub.reply.code as number) < 400 || (stub.reply.code as number) > 599) {
    throw new Error(`rhino-local: ${path}.reply.code must be an HTTP error code (400–599)`);
  }
  return {
    match: {
      method: parseOpenidmMethod(stub.match.method, `${path}.match.method`),
      resource: parseRequiredPattern(stub.match.resource, `${path}.match.resource`),
      ordinal: stub.match.ordinal as number,
    },
    reply: {
      code: stub.reply.code as number,
      ...(stub.reply.detail === undefined ? {} : { detail: parseJsonValue(stub.reply.detail, `${path}.reply.detail`) }),
      ...(stub.reply.message === undefined ? {} : { message: parseNonEmptyString(stub.reply.message, `${path}.reply.message`) }),
    },
  };
}

function parseHttpMatch(raw: unknown, path: string): HttpMatch {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, ["url", "method"]);
  const match: HttpMatch = { url: parseRequiredPattern(raw.url, `${path}.url`) };
  assignOptionalString(match, "method", raw.method, `${path}.method`);
  return match;
}

function parseHttpReply(raw: unknown, path: string): HttpReply {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, ["status", "body", "headers"]);
  if (typeof raw.status !== "number" || !Number.isInteger(raw.status)) {
    throw new Error(`rhino-local: ${path}.status must be an integer`);
  }
  const reply: HttpReply = { status: raw.status };
  if (raw.body !== undefined) {
    reply.body = parseJsonValue(raw.body, `${path}.body`);
  }
  assignStringMap(reply, "headers", raw.headers, `${path}.headers`);
  return reply;
}

function parseHttpExpect(raw: unknown, path: string): HttpExpect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, ["url", "method", "body", "times"]);
  if (raw.url === undefined) {
    throw new Error(`rhino-local: ${path}.url is required`);
  }
  const expect: HttpExpect = { url: parsePattern(raw.url, `${path}.url`) };
  assignOptionalString(expect, "method", raw.method, `${path}.method`);
  if (raw.body !== undefined) {
    expect.body = parseExpectedValue(raw.body, `${path}.body`);
  }
  assignTimes(expect, raw.times, `${path}.times`);
  return expect;
}

function parseOpenidmExpect(raw: unknown, path: string): OpenidmExpect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, ["method", "resource", "body", "actionName", "times"]);
  if (raw.method === undefined) {
    throw new Error(`rhino-local: ${path}.method is required`);
  }
  if (raw.resource === undefined) {
    throw new Error(`rhino-local: ${path}.resource is required`);
  }
  const method = parseOpenidmMethod(raw.method, `${path}.method`);
  if (raw.actionName !== undefined && method !== "action") {
    throw new Error(
      `rhino-local: ${path}.actionName is only valid when method is "action"`
    );
  }
  const expect: OpenidmExpect = {
    method,
    resource: parsePattern(raw.resource, `${path}.resource`),
  };
  if (raw.body !== undefined) {
    expect.body = parseExpectedValue(raw.body, `${path}.body`);
  }
  if (raw.actionName !== undefined) {
    expect.actionName = parsePattern(raw.actionName, `${path}.actionName`);
  }
  assignTimes(expect, raw.times, `${path}.times`);
  return expect;
}

function parseIdentityWriteExpect(raw: unknown, path: string): IdentityWriteExpect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, ["identity", "attribute", "values", "times"]);
  if (raw.identity === undefined) {
    throw new Error(`rhino-local: ${path}.identity is required`);
  }
  if (raw.attribute === undefined) {
    throw new Error(`rhino-local: ${path}.attribute is required`);
  }
  const expect: IdentityWriteExpect = {
    identity: parsePattern(raw.identity, `${path}.identity`),
    attribute: parsePattern(raw.attribute, `${path}.attribute`),
  };
  if (raw.values !== undefined) {
    expect.values = parseExpectedValue(raw.values, `${path}.values`);
  }
  assignTimes(expect, raw.times, `${path}.times`);
  return expect;
}

function parseLogExpect(raw: unknown, path: string): LogExpect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  rejectUnknownKeys(path, raw, ["level", "message", "times"]);
  if (raw.message === undefined) {
    throw new Error(`rhino-local: ${path}.message is required`);
  }
  const expect: LogExpect = {
    message: parsePattern(raw.message, `${path}.message`),
  };
  if (raw.level !== undefined) {
    expect.level = parseLogLevel(raw.level, `${path}.level`);
  }
  assignTimes(expect, raw.times, `${path}.times`);
  return expect;
}

function parseCallbackExpect(raw: unknown, path: string): CallbackExpect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (typeof raw.type !== "string" || raw.type.trim() === "") {
    throw new Error(`rhino-local: ${path}.type must be a non-empty string`);
  }
  const callback: CallbackExpect = { type: raw.type };
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "type") callback[key] = parseExpectedValue(value, `${path}.${key}`);
  }
  return callback;
}

function parseExpectedValue(raw: unknown, path: string): ExpectedValue {
  if (raw instanceof RegExp || isStandardSchema(raw)) return raw;
  if (Array.isArray(raw)) {
    assertDenseArray(raw, path);
    return raw.map((item, index) => parseExpectedValue(item, `${path}[${index}]`));
  }
  if (isPlainObject(raw)) return parseExpectedObject(raw, path);
  return parseJsonValue(raw, path);
}

function parseExpectedObject(raw: unknown, path: string): ExpectedObject {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} must be an object`);
  }
  const out: ExpectedObject = {};
  for (const [key, value] of Object.entries(raw)) {
    defineOwn(out, key, parseExpectedValue(value, `${path}.${key}`));
  }
  return out;
}

function assignExpectedObject<K extends string>(
  target: { [P in K]?: ExpectedObject }, key: K, raw: unknown, path: string
): void {
  if (raw !== undefined) target[key] = parseExpectedObject(raw, path);
}

function parseAllowUndeclared(raw: unknown, path: string): AllowUndeclared {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const flags: AllowUndeclared = {};
  for (const key of Object.keys(raw)) {
    if (!ALLOW_UNDECLARED_SET.has(key)) {
      throw unknownKeyError(path, key, ALLOW_UNDECLARED_CHANNELS);
    }
    const value = raw[key];
    if (typeof value !== "boolean") {
      throw new Error(`rhino-local: ${path}.${key} must be a boolean`);
    }
    flags[key as AllowUndeclaredChannel] = value;
  }
  return flags;
}

function parseManaged(
  raw: unknown,
  path: string
): Record<string, JsonObject[]> {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const managed: Record<string, JsonObject[]> = {};
  for (const [type, records] of Object.entries(raw)) {
    if (!Array.isArray(records)) {
      throw new Error(
        `rhino-local: ${path}.${type} must be an array of managed records`
      );
    }
    managed[type] = records.map((record, index) => {
      const value = parseJsonValue(record, `${path}.${type}[${index}]`);
      if (!isPlainObject(value)) {
        throw new Error(
          `rhino-local: ${path}.${type}[${index}] must be an object`
        );
      }
      return value;
    });
  }
  return managed;
}

function parseBindings(
  raw: unknown,
  path: string
): Record<string, JsonValue> {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const known = knownBindingNames();
  const bindings: Record<string, JsonValue> = {};
  for (const key of Object.keys(raw)) {
    if (key === "nodeState") {
      throw new Error(
        `rhino-local: ${path}.nodeState is not a seed; use given.sharedState / transientState / secureState`
      );
    }
    if (GIVEN_BINDING_SEED_SET.has(key)) {
      throw new Error(
        `rhino-local: ${path}.${key} collides with given.${key}; seed it there, not under bindings`
      );
    }
    if (!known.has(key)) {
      throw unknownKeyError(
        path,
        key,
        [...known].filter((name) => !GIVEN_BINDING_SEED_SET.has(name) && name !== "nodeState")
      );
    }
    const value = raw[key];
    bindings[key] = parseJsonValue(value, `${path}.${key}`);
  }
  return bindings;
}

function parseBindingOverrides(raw: unknown, path: string): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const known = knownBindingNames();
  const overrides: Record<string, string> = {};
  for (const [name, expression] of Object.entries(raw)) {
    if (!known.has(name)) {
      throw unknownKeyError(path, name, [...known]);
    }
    if (typeof expression !== "string" || expression.trim() === "") {
      throw new Error(`rhino-local: ${path}.${name} must be a non-empty JavaScript expression`);
    }
    overrides[name] = expression;
  }
  return overrides;
}

const IDM_IDENTITY_FIELD = /^(userName|accountStatus|_id|fr(Unindexed|Indexed)(String|Multivalued|Integer|Date)[0-9]+)$/;

function parseIdentityAttributes(raw: unknown, path: string): Record<string, IdentityAttributeMapping> {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const out: Record<string, IdentityAttributeMapping> = {};
  for (const [name, entry] of Object.entries(raw)) {
    const at = `${path}.${name}`;
    if (name.trim() === "") {
      throw new Error(`rhino-local: ${path} has an empty attribute name`);
    }
    // Keys are AM attribute names. An IDM property here is the inverted map,
    // and would silently declare an attribute no script can write.
    if (IDM_IDENTITY_FIELD.test(name) || name.startsWith("custom_")) {
      throw new Error(
        `rhino-local: ${at}: ${JSON.stringify(name)} is an IDM property name; key identityAttributes by the AM attribute name the script passes to setAttribute`
      );
    }
    if (!isPlainObject(entry)) {
      throw new Error(`rhino-local: ${at} is not an object`);
    }
    rejectUnknownKeys(at, entry, ["field", "cardinality"]);
    if (typeof entry.field !== "string" || entry.field.trim() === "") {
      throw new Error(`rhino-local: ${at}.field must be a non-empty IDM property name`);
    }
    if (entry.cardinality !== "single" && entry.cardinality !== "multi") {
      throw new Error(`rhino-local: ${at}.cardinality must be "single" or "multi"`);
    }
    out[name] = { field: entry.field, cardinality: entry.cardinality };
  }
  return out;
}

export { CaseValidationError } from "./validation-fault.ts";

/** Why a case that names the legacy engine fails. One wording, so every surface says the same. */
export const LEGACY_ENGINE_REMOVED =
  'the legacy (V1) script engine is no longer emulated; rhino-local runs next-gen scripts only. Upgrade the script to a next-gen script and drop given.engine, or leave it as "next-gen"';

function parseEngine(raw: unknown, path: string): Engine {
  if (raw === "legacy") {
    throw new Error(`rhino-local: ${path} "legacy": ${LEGACY_ENGINE_REMOVED}`);
  }
  if (typeof raw !== "string" || !ENGINE_SET.has(raw)) {
    throw new Error(
      `rhino-local: ${path} must be ${ENGINES.map((engine) => JSON.stringify(engine)).join(" or ")}`
    );
  }
  return raw as Engine;
}

function parseOpenidmMethod(raw: unknown, path: string): OpenidmMethod {
  if (typeof raw !== "string" || !OPENIDM_METHOD_SET.has(raw)) {
    throw new Error(
      `rhino-local: ${path} must be one of ${OPENIDM_METHODS.join(", ")}`
    );
  }
  return raw as OpenidmMethod;
}

function parseLogLevel(raw: unknown, path: string): LogLevel {
  if (typeof raw !== "string" || !LOG_LEVEL_SET.has(raw)) {
    throw new Error(
      `rhino-local: ${path} must be one of ${LOG_LEVELS.join(", ")}`
    );
  }
  return raw as LogLevel;
}

function parsePattern(raw: unknown, path: string): Pattern {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw instanceof RegExp) {
    return raw;
  }
  throw new Error(`rhino-local: ${path} must be a string or RegExp`);
}

function parseNonEmptyString(raw: unknown, path: string): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`rhino-local: ${path} must be a non-empty string`);
  }
  return raw;
}

function parseArray<T>(
  raw: unknown,
  path: string,
  item: (value: unknown, itemPath: string) => T
): T[] {
  if (!Array.isArray(raw)) {
    throw new Error(`rhino-local: ${path} is not an array`);
  }
  assertDenseArray(raw, path);
  return raw.map((value, index) => item(value, `${path}[${index}]`));
}

function parseStringArrayMap(
  raw: unknown,
  path: string
): Record<string, string[]> {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const map: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      !Array.isArray(value) ||
      value.some((entry) => typeof entry !== "string")
    ) {
      throw new Error(
        `rhino-local: ${path}.${key} must be an array of strings`
      );
    }
    map[key] = value.slice();
  }
  return map;
}

function assignJsonObject<K extends string>(
  target: { [P in K]?: JsonObject },
  key: K,
  raw: unknown,
  path: string
): void {
  if (raw === undefined) {
    return;
  }
  target[key] = parseJsonObject(raw, path);
}

function assignString<K extends string>(
  target: { [P in K]?: string },
  key: K,
  raw: unknown,
  path: string
): void {
  if (raw === undefined) {
    return;
  }
  if (typeof raw !== "string") {
    throw new Error(`rhino-local: ${path} must be a string`);
  }
  target[key] = raw;
}

function assignOptionalString<K extends string>(
  target: { [P in K]?: string },
  key: K,
  raw: unknown,
  path: string
): void {
  if (raw === undefined) {
    return;
  }
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`rhino-local: ${path} must be a non-empty string`);
  }
  target[key] = raw;
}

function assignStringMap<K extends string>(
  target: { [P in K]?: Record<string, string> },
  key: K,
  raw: unknown,
  path: string
): void {
  if (raw === undefined) {
    return;
  }
  target[key] = parseStringMap(raw, path);
}

function assignStringArrayMap<K extends string>(
  target: { [P in K]?: Record<string, string[]> },
  key: K,
  raw: unknown,
  path: string
): void {
  if (raw === undefined) {
    return;
  }
  target[key] = parseStringArrayMap(raw, path);
}

function assignTimes(target: { times?: number }, raw: unknown, path: string): void {
  if (raw === undefined) {
    return;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new Error(`rhino-local: ${path} must be a non-negative integer`);
  }
  target.times = raw;
}

function rejectUnknownKeys(
  path: string,
  raw: Record<string, unknown>,
  allowed: readonly string[]
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(raw)) {
    if (!allowedSet.has(key)) {
      throw unknownKeyError(path, key, allowed);
    }
  }
}
