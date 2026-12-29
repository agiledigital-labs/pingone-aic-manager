import { parseIdentityCustomAttrs, parseIdentityCustomAttrsOwnedKeys, parseIdentityDates } from "./identity.ts";
import { deepEqual } from "./equal.ts";
import { CHANNELS, LOG_LEVELS, OPENIDM_METHODS, STATE_CHANNELS } from "./types.ts";
import type {
  AccessTokenEffect,
  AccessTokenState,
  Channel,
  CompleteRecordedEffects,
  ConfigProviderEffect,
  HttpEffect,
  JsonObject,
  JsonValue,
  LibraryEffect,
  LogEffect,
  LogLevel,
  MayActEffect,
  NameIdEffect,
  OidcClaimsEffect,
  OpenidmEffect,
  OpenidmMethod,
  RecordingEvidence,
  SocialIdpEffect,
  StateBucket,
  StateChannel,
  UnbucketedStateMutation,
  ValidateScopeEffect,
} from "./types.ts";
import { formatValue, isPlainObject, parseCallbackEffect, parseIdentityWriteEffect, parseJsonObject, parseJsonValue } from "./util.ts";

const OPENIDM_METHOD_SET: ReadonlySet<string> = new Set(OPENIDM_METHODS);
const LOG_LEVEL_SET: ReadonlySet<string> = new Set(LOG_LEVELS);
const CHANNEL_SET: ReadonlySet<string> = new Set(CHANNELS);
const STATE_CHANNEL_SET: ReadonlySet<string> = new Set(STATE_CHANNELS);

/**
 * Channels 0.1.2 did not record. 0.1.2 accepted `putSessionProperty` and
 * `identity.store()` and recorded neither, so effects without these keys are
 * parsed as UNOBSERVED rather than empty: an empty bucket would assert "the
 * script changed nothing" about a run that may have.
 */
const LATER_CHANNELS: ReadonlySet<Channel> = new Set<Channel>(["sessionProperties", "identityWrites"]);

export function exactEvidence(): RecordingEvidence {
  return {
    stateBuckets: "exact",
    ambientState: {},
    unbucketedState: [],
    unobservedChannels: [],
  };
}

/**
 * Validate effects from any producer and fill the channels it omitted. The
 * omitted ones are listed in `evidence.unobservedChannels`, so a judge or a
 * diff reports them as gaps instead of reading them as empty.
 */
export function normaliseEffects(raw: unknown): CompleteRecordedEffects {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects is not an object");
  }
  const absent: Channel[] = [];
  for (const key of CHANNELS) {
    // An own key holding `undefined` is an absent channel, not an empty one:
    // `{identityWrites: undefined}` must not read as "observed, no writes".
    if (raw[key] !== undefined) {
      continue;
    }
    if (!LATER_CHANNELS.has(key)) {
      throw new Error(
        `rhino-local: effects is missing ${key} — a runner that does not record a channel would silently assert nothing`
      );
    }
    absent.push(key);
  }
  if (raw.outcome !== null && typeof raw.outcome !== "string") {
    throw new Error("rhino-local: effects.outcome must be a string or null");
  }
  const recorded: CompleteRecordedEffects = {
    outcome: raw.outcome,
    sharedState: parseStateBucket(raw.sharedState, "effects.sharedState"),
    transientState: parseStateBucket(
      raw.transientState,
      "effects.transientState"
    ),
    secureState: parseStateBucket(raw.secureState, "effects.secureState"),
    sessionProperties: raw.sessionProperties === undefined
      ? { initial: {}, final: {} }
      : parseStateBucket(raw.sessionProperties, "effects.sessionProperties"),
    callbacks: parseArray(raw.callbacks, "effects.callbacks", parseCallbackEffect),
    openidm: parseArray(raw.openidm, "effects.openidm", parseOpenidmEffect),
    http: parseArray(raw.http, "effects.http", parseHttpEffect),
    logs: parseArray(raw.logs, "effects.logs", parseLogEffect),
    identityWrites: raw.identityWrites === undefined
      ? []
      : parseArray(raw.identityWrites, "effects.identityWrites", parseIdentityWriteEffect),
  };
  if (raw.accessToken !== undefined) {
    recorded.accessToken = parseAccessTokenEffect(raw.accessToken);
  }
  if (raw.oidc !== undefined) {
    recorded.oidc = parseOidcClaimsEffect(raw.oidc);
  }
  if (raw.socialIdp !== undefined) {
    recorded.socialIdp = parseSocialIdpEffect(raw.socialIdp);
  }
  if (raw.configProvider !== undefined) {
    recorded.configProvider = parseConfigProviderEffect(raw.configProvider);
  }
  if (raw.validateScope !== undefined) {
    recorded.validateScope = parseValidateScopeEffect(raw.validateScope);
  }
  if (raw.mayAct !== undefined) {
    recorded.mayAct = parseMayActEffect(raw.mayAct);
  }
  if (raw.nameId !== undefined) {
    recorded.nameId = parseNameIdEffect(raw.nameId);
  }
  if (raw.returns !== undefined) {
    recorded.returns = parseLibraryEffect(raw.returns);
  }
  if (raw.discardedOutcome !== undefined) {
    if (raw.discardedOutcome !== null && typeof raw.discardedOutcome !== "string") {
      throw new Error("rhino-local: effects.discardedOutcome must be a string or null");
    }
    recorded.discardedOutcome = raw.discardedOutcome;
  }
  if (raw.managedStore !== undefined) {
    // What carryGiven seeds the next pass from; dropping it would replay the
    // pass's starting records and undo every write the pass made.
    recorded.managedStore = parseManagedStore(raw.managedStore);
  }
  if (raw.identityCustomAttrs !== undefined) {
    recorded.identityCustomAttrs = parseIdentityCustomAttrs(raw.identityCustomAttrs, recorded.managedStore, "effects.identityCustomAttrs");
  }
  if (raw.identityCustomAttrsOwnedKeys !== undefined) {
    recorded.identityCustomAttrsOwnedKeys = parseIdentityCustomAttrsOwnedKeys(raw.identityCustomAttrsOwnedKeys, recorded.managedStore, recorded.identityCustomAttrs, "effects.identityCustomAttrsOwnedKeys");
  }
  if (raw.identityDates !== undefined) {
    recorded.identityDates = parseIdentityDates(raw.identityDates, "effects.identityDates");
  }
  if (raw.evidence !== undefined) {
    recorded.evidence = parseRecordingEvidence(raw.evidence);
    for (const channel of recorded.evidence.unobservedChannels) {
      if (recordedChannelHasValues(recorded, channel)) {
        throw new Error(
          `rhino-local: effects.${channel} cannot contain values while evidence marks it unobserved`
        );
      }
    }
  }
  if (absent.length > 0) {
    const evidence = recorded.evidence ?? exactEvidence();
    recorded.evidence = {
      ...evidence,
      unobservedChannels: [...new Set([...evidence.unobservedChannels, ...absent])],
    };
  }
  return recorded;
}

function parseAccessTokenEffect(raw: unknown): AccessTokenEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.accessToken is not an object");
  }
  if (raw.refusal !== null && typeof raw.refusal !== "string") {
    throw new Error("rhino-local: effects.accessToken.refusal must be a string or null");
  }
  return {
    initial: parseAccessTokenState(raw.initial, "effects.accessToken.initial"),
    final: parseAccessTokenState(raw.final, "effects.accessToken.final"),
    refusal: raw.refusal,
  };
}

function parseSocialIdpEffect(raw: unknown): SocialIdpEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.socialIdp is not an object");
  }
  if (raw.returned !== "profile" && raw.returned !== "none") {
    throw new Error(`rhino-local: effects.socialIdp.returned must be "profile" or "none"`);
  }
  if (raw.refusal !== null && typeof raw.refusal !== "string") {
    throw new Error("rhino-local: effects.socialIdp.refusal must be a string or null");
  }
  return {
    returned: raw.returned,
    profile: raw.profile === null ? null : parseJsonObject(raw.profile, "effects.socialIdp.profile"),
    refusal: raw.refusal,
  };
}

function parseLibraryEffect(raw: unknown): LibraryEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.returns is not an object");
  }
  if (raw.status !== "returned" && raw.status !== "thrown") {
    throw new Error("rhino-local: effects.returns.status must be \"returned\" or \"thrown\"");
  }
  if (raw.phase !== "export" && raw.phase !== "module") {
    throw new Error("rhino-local: effects.returns.phase must be \"export\" or \"module\"");
  }
  if (typeof raw.undefined !== "boolean") {
    throw new Error("rhino-local: effects.returns.undefined must be a boolean");
  }
  if (typeof raw.type !== "string" || typeof raw.name !== "string" || typeof raw.message !== "string") {
    throw new Error("rhino-local: effects.returns type, name and message must be strings");
  }
  return {
    status: raw.status,
    phase: raw.phase,
    undefined: raw.undefined,
    value: raw.value === undefined ? null : parseJsonValue(raw.value, "effects.returns.value"),
    type: raw.type,
    name: raw.name,
    message: raw.message,
  };
}

function parseNameIdEffect(raw: unknown): NameIdEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.nameId is not an object");
  }
  if (typeof raw.accepted !== "boolean") {
    throw new Error("rhino-local: effects.nameId.accepted must be a boolean");
  }
  if (raw.value !== null && typeof raw.value !== "string") {
    throw new Error("rhino-local: effects.nameId.value must be a string or null");
  }
  if (typeof raw.format !== "string") {
    throw new Error("rhino-local: effects.nameId.format must be a string");
  }
  if (raw.refusal !== null && typeof raw.refusal !== "string") {
    throw new Error("rhino-local: effects.nameId.refusal must be a string or null");
  }
  if (raw.accepted !== (raw.value !== null) || raw.accepted !== (raw.refusal === null)) {
    throw new Error("rhino-local: effects.nameId accepted, value and refusal disagree");
  }
  return { accepted: raw.accepted, value: raw.value, format: raw.format, refusal: raw.refusal };
}

function parseMayActEffect(raw: unknown): MayActEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.mayAct is not an object");
  }
  if (raw.status !== 200 && raw.status !== 500) {
    throw new Error("rhino-local: effects.mayAct.status must be 200 or 500");
  }
  const flag = (value: unknown, key: string): boolean => {
    if (typeof value !== "boolean") {
      throw new Error(`rhino-local: effects.mayAct.${key} must be a boolean`);
    }
    return value;
  };
  const claim = (value: unknown, key: string): JsonValue | null => {
    if (value === null) return null;
    return parseJsonValue(value, `effects.mayAct.${key}`);
  };
  const strings = (value: unknown, key: string, nullable: boolean): string[] | null => {
    if (value === null && nullable) return null;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new Error(`rhino-local: effects.mayAct.${key} must be an array of strings${nullable ? " or null" : ""}`);
    }
    return value.slice() as string[];
  };
  if (raw.refusal !== null && typeof raw.refusal !== "string") {
    throw new Error("rhino-local: effects.mayAct.refusal must be a string or null");
  }
  const seedScope = strings(raw.seedScope, "seedScope", false);
  return {
    status: raw.status,
    mayActPresent: flag(raw.mayActPresent, "mayActPresent"),
    mayAct: claim(raw.mayAct, "mayAct"),
    actPresent: flag(raw.actPresent, "actPresent"),
    act: claim(raw.act, "act"),
    scope: strings(raw.scope, "scope", true),
    seedScope: seedScope ?? [],
    refusal: raw.refusal,
  };
}

function parseValidateScopeEffect(raw: unknown): ValidateScopeEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.validateScope is not an object");
  }
  if (raw.returned !== "scopes" && raw.returned !== "none") {
    throw new Error(`rhino-local: effects.validateScope.returned must be "scopes" or "none"`);
  }
  if (typeof raw.status !== "number" || ![200, 400, 403, 500].includes(raw.status)) {
    throw new Error("rhino-local: effects.validateScope.status must be 200, 400, 403 or 500");
  }
  const strOrNull = (v: unknown, key: string): string | null => {
    if (v !== null && typeof v !== "string") throw new Error(`rhino-local: effects.validateScope.${key} must be a string or null`);
    return v;
  };
  let granted: string[] | null = null;
  if (raw.granted !== null) {
    if (!Array.isArray(raw.granted) || raw.granted.some((s) => typeof s !== "string")) {
      throw new Error("rhino-local: effects.validateScope.granted must be an array of strings or null");
    }
    granted = raw.granted.slice() as string[];
  }
  return {
    returned: raw.returned,
    status: raw.status,
    granted,
    invalidScope: strOrNull(raw.invalidScope, "invalidScope"),
    refusal: strOrNull(raw.refusal, "refusal"),
  };
}

function parseConfigProviderEffect(raw: unknown): ConfigProviderEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.configProvider is not an object");
  }
  if (raw.returned !== "config" && raw.returned !== "none") {
    throw new Error(`rhino-local: effects.configProvider.returned must be "config" or "none"`);
  }
  if (raw.refusal !== null && typeof raw.refusal !== "string") {
    throw new Error("rhino-local: effects.configProvider.refusal must be a string or null");
  }
  return {
    returned: raw.returned,
    config: raw.config === null ? null : parseJsonObject(raw.config, "effects.configProvider.config"),
    refusal: raw.refusal,
  };
}

function parseOidcClaimsEffect(raw: unknown): OidcClaimsEffect {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.oidc is not an object");
  }
  if (raw.returned !== "claims" && raw.returned !== "none") {
    throw new Error(`rhino-local: effects.oidc.returned must be "claims" or "none"`);
  }
  if (raw.refusal !== null && typeof raw.refusal !== "string") {
    throw new Error("rhino-local: effects.oidc.refusal must be a string or null");
  }
  return {
    returned: raw.returned,
    userinfo: parseJsonObject(raw.userinfo, "effects.oidc.userinfo"),
    idToken: parseJsonObject(raw.idToken, "effects.oidc.idToken"),
    compositeScopes: parseJsonValue(raw.compositeScopes, "effects.oidc.compositeScopes"),
    refusal: raw.refusal,
  };
}

function parseAccessTokenState(raw: unknown, path: string): AccessTokenState {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (!Array.isArray(raw.scope) || raw.scope.some((item) => typeof item !== "string")) {
    throw new Error(`rhino-local: ${path}.scope must be an array of strings`);
  }
  const scope = (raw.scope as string[]).slice();
  if (typeof raw.expiryTime !== "number") {
    throw new Error(`rhino-local: ${path}.expiryTime must be a number`);
  }
  const value = (key: string): AccessTokenState["nonce"] =>
    raw[key] === undefined ? null : parseJsonValue(raw[key], `${path}.${key}`);
  return {
    fields: parseJsonObject(raw.fields, `${path}.fields`),
    responseFields: parseJsonObject(raw.responseFields, `${path}.responseFields`),
    scope,
    expiryTime: raw.expiryTime,
    nonce: value("nonce"),
    authLevel: value("authLevel"),
    claims: value("claims"),
    act: value("act"),
    mayAct: value("mayAct"),
    permissions: value("permissions"),
  };
}

function parseManagedStore(raw: unknown): Record<string, JsonObject[]> {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.managedStore is not an object");
  }
  const store: Record<string, JsonObject[]> = {};
  for (const [collection, rows] of Object.entries(raw)) {
    store[collection] = parseArray(
      rows,
      `effects.managedStore.${collection}`,
      (value, path) => parseJsonObject(value, path)
    );
  }
  return store;
}

function parseRecordingEvidence(raw: unknown): RecordingEvidence {
  if (!isPlainObject(raw)) {
    throw new Error("rhino-local: effects.evidence is not an object");
  }
  for (const key of [
    "stateBuckets",
    "ambientState",
    "unbucketedState",
    "unobservedChannels",
  ]) {
    if (!(key in raw)) {
      throw new Error(`rhino-local: effects.evidence is missing ${key}`);
    }
  }
  const unobservedChannels = parseStringArray(
    raw.unobservedChannels,
    "effects.evidence.unobservedChannels",
    CHANNEL_SET
  ) as Channel[];
  if (raw.stateBuckets !== "exact" && raw.stateBuckets !== "unified") {
    throw new Error(
      'rhino-local: effects.evidence.stateBuckets must be "exact" or "unified"'
    );
  }
  return {
    stateBuckets: raw.stateBuckets,
    ambientState: parseJsonObject(
      raw.ambientState,
      "effects.evidence.ambientState"
    ),
    unbucketedState: parseArray(
      raw.unbucketedState,
      "effects.evidence.unbucketedState",
      parseUnbucketedMutation
    ),
    unobservedChannels,
  };
}

function parseUnbucketedMutation(
  raw: unknown,
  path: string
): UnbucketedStateMutation {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (typeof raw.operation !== "string") {
    throw new Error(`rhino-local: ${path}.operation must be a string`);
  }
  if (typeof raw.key !== "string") {
    throw new Error(`rhino-local: ${path}.key must be a string`);
  }
  const possibleBuckets = parseStringArray(
    raw.possibleBuckets,
    `${path}.possibleBuckets`,
    STATE_CHANNEL_SET
  ) as StateChannel[];
  if (possibleBuckets.length === 0) {
    throw new Error(`rhino-local: ${path}.possibleBuckets must not be empty`);
  }
  if (raw.operation === "added") {
    return {
      operation: "added",
      key: raw.key,
      after: parseJsonValue(raw.after, `${path}.after`),
      possibleBuckets,
    };
  }
  if (raw.operation === "changed") {
    return {
      operation: "changed",
      key: raw.key,
      before: parseJsonValue(raw.before, `${path}.before`),
      after: parseJsonValue(raw.after, `${path}.after`),
      possibleBuckets,
    };
  }
  if (raw.operation === "removed") {
    return {
      operation: "removed",
      key: raw.key,
      before: parseJsonValue(raw.before, `${path}.before`),
      possibleBuckets,
    };
  }
  throw new Error(
    `rhino-local: ${path}.operation must be added, changed, or removed`
  );
}

function parseStringArray(
  raw: unknown,
  path: string,
  allowed: ReadonlySet<string>
): string[] {
  if (!Array.isArray(raw) || raw.some((value) => typeof value !== "string")) {
    throw new Error(`rhino-local: ${path} must be an array of strings`);
  }
  const values = raw as string[];
  for (const value of values) {
    if (!allowed.has(value)) {
      throw new Error(`rhino-local: ${path} contains unknown value ${formatValue(value)}`);
    }
  }
  return [...new Set(values)];
}

function recordedChannelHasValues(
  effects: CompleteRecordedEffects,
  channel: Channel
): boolean {
  if (channel === "outcome") {
    return effects.outcome !== null;
  }
  if (channel === "sharedState" || channel === "transientState" || channel === "secureState" || channel === "sessionProperties") {
    return !deepEqual(effects[channel].initial, effects[channel].final);
  }
  return effects[channel].length > 0;
}

function parseStateBucket(raw: unknown, path: string): StateBucket {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (!("initial" in raw) || !("final" in raw)) {
    throw new Error(`rhino-local: ${path} must have initial and final objects`);
  }
  return {
    initial: parseJsonObject(raw.initial, `${path}.initial`),
    final: parseJsonObject(raw.final, `${path}.final`),
  };
}

function parseOpenidmEffect(raw: unknown, path: string): OpenidmEffect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (typeof raw.method !== "string" || !OPENIDM_METHOD_SET.has(raw.method)) {
    throw new Error(
      `rhino-local: ${path}.method must be one of ${OPENIDM_METHODS.join(", ")}`
    );
  }
  if (typeof raw.resource !== "string") {
    throw new Error(`rhino-local: ${path}.resource must be a string`);
  }
  const effect: OpenidmEffect = {
    method: raw.method as OpenidmMethod,
    resource: raw.resource,
  };
  if (raw.body !== undefined) {
    effect.body = parseJsonValue(raw.body, `${path}.body`);
  }
  if (raw.actionName !== undefined) {
    if (typeof raw.actionName !== "string") {
      throw new Error(`rhino-local: ${path}.actionName must be a string`);
    }
    effect.actionName = raw.actionName;
  }
  return effect;
}

function parseHttpEffect(raw: unknown, path: string): HttpEffect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (typeof raw.url !== "string") {
    throw new Error(`rhino-local: ${path}.url must be a string`);
  }
  if (typeof raw.method !== "string" || raw.method.trim() === "") {
    throw new Error(`rhino-local: ${path}.method must be a non-empty string`);
  }
  const effect: HttpEffect = { url: raw.url, method: raw.method };
  if (raw.body !== undefined) {
    effect.body = parseJsonValue(raw.body, `${path}.body`);
  }
  return effect;
}

function parseLogEffect(raw: unknown, path: string): LogEffect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (typeof raw.level !== "string" || !LOG_LEVEL_SET.has(raw.level)) {
    throw new Error(
      `rhino-local: ${path}.level must be one of ${LOG_LEVELS.join(", ")}`
    );
  }
  if (typeof raw.message !== "string") {
    throw new Error(`rhino-local: ${path}.message must be a string`);
  }
  return { level: raw.level as LogLevel, message: raw.message };
}

function parseArray<T>(
  raw: unknown,
  path: string,
  item: (value: unknown, itemPath: string) => T
): T[] {
  if (!Array.isArray(raw)) {
    throw new Error(`rhino-local: ${path} is not an array`);
  }
  return raw.map((value, index) => item(value, `${path}[${index}]`));
}
