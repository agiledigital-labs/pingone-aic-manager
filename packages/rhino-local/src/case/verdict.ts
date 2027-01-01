import { matchesPattern } from "./equal.ts";
import { matchesValue } from "./matcher.ts";
import { isPortable } from "./portable.ts";
import { DEFAULT_ALLOW_UNDECLARED, ALLOW_UNDECLARED_CHANNELS, OPENIDM_WRITE_METHODS, STATE_CHANNELS } from "./types.ts";
import type {
  AllowUndeclared,
  AllowUndeclaredChannel,
  CallbackEffect,
  Case,
  Channel,
  CompleteRecordedEffects,
  Expect,
  HttpEffect,
  HttpExpect,
  IdentityWriteEffect,
  IdentityWriteExpect,
  LogEffect,
  LogExpect,
  Mismatch,
  OpenidmEffect,
  OpenidmExpect,
  RecordingEvidence,
  StateDiff,
  Unverified,
  Verdict,
} from "./types.ts";
import { formatValue } from "./util.ts";
import { validateCase } from "./validate.ts";
import { judgeState, reconcileUnbucketedState } from "./state-verdict.ts";
import { miss, remedy } from "./mismatch.ts";
import { judgeAccessToken, judgeConfigProvider, judgeLibrary, judgeMayAct, judgeNameId, judgeOidcClaims, judgeSocialIdp, judgeValidateScope } from "./context-verdicts.ts";
import { exactEvidence, normaliseEffects } from "./effects.ts";

const WRITE_METHODS: ReadonlySet<string> = new Set(OPENIDM_WRITE_METHODS);

export type Strictness = { [K in AllowUndeclaredChannel]: boolean };

/**
 * Pure function: (case, recorded effects) → pass/fail with a readable
 * explanation of each difference. Does not run a script.
 */
export function judge(input: unknown, effects: unknown): Verdict {
  const kase = validateCase(input);
  const recorded = normaliseEffects(effects);
  const strictness = resolveStrictness(kase.expect);
  const evidence = recorded.evidence ?? exactEvidence();
  const unobserved = new Set(evidence.unobservedChannels);
  const reconciled = reconcileUnbucketedState(
    kase.expect,
    evidence.unbucketedState,
    strictness
  );
  const unverified: Unverified[] = [
    ...reconciled.unverified,
    ...qualifyUnifiedState(kase.expect, strictness, evidence),
    ...qualifyUnobserved(kase.expect, strictness, evidence.unobservedChannels),
  ];
  const mismatches: Mismatch[] = [
    ...reconciled.mismatches,
    ...(unobserved.has("outcome") ? [] : judgeOutcome(kase, recorded)),
    ...(unobserved.has("sharedState") ? [] : judgeState(
      "sharedState",
      kase.expect.sharedState,
      recorded.sharedState,
      strictness.sharedState,
      reconciled.handled.sharedState
    )),
    ...(unobserved.has("transientState") ? [] : judgeState(
      "transientState",
      kase.expect.transientState,
      recorded.transientState,
      strictness.transientState,
      reconciled.handled.transientState
    )),
    ...(unobserved.has("secureState") ? [] : judgeState(
      "secureState",
      kase.expect.secureState,
      recorded.secureState,
      strictness.secureState,
      reconciled.handled.secureState
    )),
    ...(unobserved.has("sessionProperties") ? [] : judgeState(
      "sessionProperties",
      kase.expect.sessionProperties,
      recorded.sessionProperties,
      strictness.sessionProperties
    )),
    ...(unobserved.has("callbacks")
      ? []
      : judgeCallbacks(kase.expect, recorded, strictness.callbacks)),
    ...(unobserved.has("openidm")
      ? []
      : judgeOpenidm(kase.expect, recorded, strictness)),
    ...(unobserved.has("http")
      ? []
      : judgeHttp(kase.expect, recorded, strictness.http)),
    ...(unobserved.has("logs")
      ? []
      : judgeLogs(kase.expect, recorded, strictness.logs)),
    ...(unobserved.has("identityWrites")
      ? []
      : judgeIdentityWrites(kase.expect, recorded, strictness.identityWrites)),
    ...(kase.context === "OAUTH2_ACCESS_TOKEN_MODIFICATION"
      ? judgeAccessToken(kase.expect, recorded, strictness.accessToken)
      : []),
    ...(kase.context === "OIDC_CLAIMS"
      ? judgeOidcClaims(kase.expect, recorded, strictness.oidc)
      : []),
    ...(kase.context === "SOCIAL_IDP_PROFILE_TRANSFORMATION" || kase.context === "SOCIAL_PROVIDER_HANDLER_NODE"
      ? judgeSocialIdp(kase.expect, recorded, strictness.socialIdp)
      : []),
    ...(kase.context === "CONFIG_PROVIDER_NODE"
      ? judgeConfigProvider(kase.expect, recorded, strictness.configProvider)
      : []),
    ...(kase.context === "OAUTH2_VALIDATE_SCOPE"
      ? judgeValidateScope(kase.expect, recorded, strictness.validateScope)
      : []),
    ...(kase.context === "OAUTH2_MAY_ACT"
      ? judgeMayAct(kase.expect, recorded, strictness.mayAct)
      : []),
    ...(kase.context === "SAML2_NAMEID_MAPPER"
      ? judgeNameId(kase.expect, recorded, strictness.nameId)
      : []),
    ...(kase.context === "LIBRARY"
      ? judgeLibrary(kase.expect, recorded, strictness.returns)
      : []),
  ];
  return {
    pass: mismatches.length === 0,
    conclusive: unverified.length === 0,
    portable: isPortable(kase),
    mismatches,
    unverified,
    summary: mismatches.length === 0 ? "" : formatSummary(kase, mismatches),
  };
}

function qualifyUnobserved(
  expect: Expect,
  strictness: Strictness,
  channels: Channel[]
): Unverified[] {
  const gaps: Unverified[] = [];
  for (const channel of channels) {
    if (!needsObservation(channel, expect, strictness)) {
      continue;
    }
    gaps.push({
      channel,
      path: channel,
      message: `${channel}: the runner cannot observe this channel, so its expectations or undeclared-effect policy were not verified`,
    });
  }
  return gaps;
}

function qualifyUnifiedState(
  expect: Expect,
  strictness: Strictness,
  evidence: RecordingEvidence
): Unverified[] {
  if (evidence.stateBuckets === "exact") {
    return [];
  }
  const needsBuckets =
    STATE_CHANNELS.some((channel) => stateDiffHasEntries(expect[channel])) ||
    STATE_CHANNELS.some((channel) => !strictness[channel]);
  if (!needsBuckets) {
    return [];
  }
  return [
    {
      channel: "nodeState",
      path: "buckets",
      message:
        "nodeState: the runner observes one unified view; per-bucket absence and hidden lower-precedence writes were not verified",
    },
  ];
}

function needsObservation(
  channel: Channel,
  expect: Expect,
  strictness: Strictness
): boolean {
  if (channel === "outcome") {
    return true;
  }
  if (channel === "sharedState" || channel === "transientState" || channel === "secureState" || channel === "sessionProperties") {
    return stateDiffHasEntries(expect[channel]) || !strictness[channel];
  }
  if (channel === "callbacks") {
    return (expect.callbacks?.length ?? 0) > 0 || !strictness.callbacks;
  }
  if (channel === "openidm") {
    return (
      (expect.openidm?.length ?? 0) > 0 ||
      !strictness.openidmWrites ||
      !strictness.openidmReads
    );
  }
  if (channel === "http") {
    return (expect.http?.length ?? 0) > 0 || !strictness.http;
  }
  if (channel === "identityWrites") {
    return (expect.identityWrites?.length ?? 0) > 0 || !strictness.identityWrites;
  }
  return (expect.logs?.length ?? 0) > 0 || !strictness.logs;
}

function stateDiffHasEntries(diff: StateDiff | undefined): boolean {
  return (
    Object.keys(diff?.added ?? {}).length > 0 ||
    Object.keys(diff?.changed ?? {}).length > 0 ||
    (diff?.removed?.length ?? 0) > 0
  );
}

function resolveStrictness(expect: Expect): Strictness {
  const resolved: Strictness = { ...DEFAULT_ALLOW_UNDECLARED };
  if (expect.openidm !== undefined) {
    resolved.openidmReads = false;
  }
  if (expect.logs !== undefined) {
    resolved.logs = false;
  }
  const flags: AllowUndeclared | undefined = expect.allowUndeclared;
  if (flags === undefined) {
    return resolved;
  }
  for (const key of ALLOW_UNDECLARED_CHANNELS) {
    const value = flags[key];
    if (value !== undefined) {
      resolved[key] = value;
    }
  }
  return resolved;
}

function judgeOutcome(kase: Case, effects: CompleteRecordedEffects): Mismatch[] {
  if (effects.outcome === kase.expect.outcome) {
    return [];
  }
  const actual =
    effects.outcome === null ? "<no outcome>" : formatValue(effects.outcome);
  const wanted =
    kase.expect.outcome === null
      ? "<no outcome>"
      : formatValue(kase.expect.outcome);
  // Expecting no outcome is expecting a suspend, so say that rather than
  // "expected <no outcome>, actual \"true\"" — the script did not fail to
  // produce something, it failed to stop and ask.
  if (kase.expect.outcome === null) {
    return [
      miss(
        "outcome",
        "outcome",
        wanted,
        actual,
        `outcome: expected the pass to suspend with callbacks and decide nothing, but it reached ${actual}`
      ),
    ];
  }
  // An outcome outside the declared vocabulary is a harness configuration
  // fault, not the script behaving differently from expectation, and it
  // supersedes the ordinary mismatch because the ordinary message ("expected
  // X, actual Y") invites you to go and look at Y's branch — when the real
  // problem is that Y is not wired into the journey at all. On a tenant this
  // is the difference between a readable failure and a bare 401.
  if (
    kase.outcomes !== undefined &&
    effects.outcome !== null &&
    !kase.outcomes.includes(effects.outcome)
  ) {
    const declared = kase.outcomes.map((name) => formatValue(name)).join(", ");
    return [
      miss(
        "outcome",
        "outcome",
        wanted,
        actual,
        `outcome: script produced ${actual}, which case.outcomes does not declare [${declared}] — fix the typo or declare it; on a tenant an undeclared outcome answers 401 with no callback, identical to a compile error`
      ),
    ];
  }
  const message =
    effects.outcome === null
      ? effects.callbacks.length > 0
        ? `outcome: expected ${wanted}, but the script queued ${effects.callbacks.length} callbacks, so AM suspends${effects.discardedOutcome === null || effects.discardedOutcome === undefined ? "" : ` and discards the recorded outcome ${formatValue(effects.discardedOutcome)}`}`
        : `outcome: expected ${wanted}, script produced no outcome`
      : `outcome: expected ${wanted}, actual ${actual}`;
  return [miss("outcome", "outcome", wanted, actual, message)];
}

function judgeCallbacks(
  expect: Expect,
  effects: CompleteRecordedEffects,
  allowUndeclared: boolean
): Mismatch[] {
  const expected = expect.callbacks ?? [];
  const actual = effects.callbacks;
  if (allowUndeclared) {
    if (isSubsequence(expected, actual)) {
      return [];
    }
    return [
      miss(
        "callbacks",
        "callbacks",
        formatValue(expected),
        formatValue(actual),
        "callbacks: expected callbacks did not appear in order"
      ),
    ];
  }
  const mismatches: Mismatch[] = [];
  const length = Math.max(expected.length, actual.length);
  for (let index = 0; index < length; index += 1) {
    const want = expected[index];
    const got = actual[index];
    if (want !== undefined && matchesValue(want, got)) {
      continue;
    }
    mismatches.push(
      miss(
        "callbacks",
        `[${index}]`,
        want === undefined ? "(none)" : formatValue(want),
        got === undefined ? "(none)" : formatValue(got),
        want === undefined
          ? `callbacks: [${index}] differed${remedy("callbacks", "callbacks", "callback", false)}`
          : `callbacks: [${index}] differed`
      )
    );
  }
  return mismatches;
}

function isSubsequence(
  expected: NonNullable<Expect["callbacks"]>,
  actual: CallbackEffect[]
): boolean {
  let index = 0;
  for (const item of actual) {
    const want = expected[index];
    if (want !== undefined && matchesValue(want, item)) {
      index += 1;
    }
  }
  return index === expected.length;
}

function judgeOpenidm(
  expect: Expect,
  effects: CompleteRecordedEffects,
  strictness: Strictness
): Mismatch[] {
  const expected = expect.openidm ?? [];
  const mismatches: Mismatch[] = [];
  const declared = new Set<number>();
  for (const item of expected) {
    const matched = matchIndices(item, effects.openidm, openidmMatches);
    const times = item.times !== undefined ? item.times : 1;
    for (const index of matched) {
      declared.add(index);
    }
    if (matched.length !== times) {
      mismatches.push(
        miss(
          "openidm",
          formatOpenidmExpect(item),
          `${times}`,
          `${matched.length}`,
          `openidm: expected ${times} ${formatOpenidmExpect(item)}, actual ${matched.length}`
        )
      );
    }
  }
  for (let index = 0; index < effects.openidm.length; index += 1) {
    if (declared.has(index)) {
      continue;
    }
    const actual = effects.openidm[index];
    if (actual === undefined) {
      continue;
    }
    const write = WRITE_METHODS.has(actual.method);
    if (write && strictness.openidmWrites) {
      continue;
    }
    if (!write && strictness.openidmReads) {
      continue;
    }
    const kind = write ? "write" : "read";
    mismatches.push(
      miss(
        "openidm",
        formatOpenidm(actual),
        "(none)",
        formatOpenidm(actual),
        `openidm: undeclared ${kind} ${formatOpenidm(actual)}` +
          (write
            ? remedy("openidmWrites", "openidm", "call", false)
            : remedy("openidmReads", "openidm", "call", expect.openidm !== undefined))
      )
    );
  }
  return mismatches;
}

function judgeHttp(
  expect: Expect,
  effects: CompleteRecordedEffects,
  allowUndeclared: boolean
): Mismatch[] {
  const expected = expect.http ?? [];
  const mismatches: Mismatch[] = [];
  const declared = new Set<number>();
  for (const item of expected) {
    const matched = matchIndices(item, effects.http, httpMatches);
    const times = item.times !== undefined ? item.times : 1;
    for (const index of matched) {
      declared.add(index);
    }
    if (matched.length !== times) {
      mismatches.push(
        miss(
          "http",
          formatHttpExpect(item),
          `${times}`,
          `${matched.length}`,
          `http: expected ${times} request matching ${formatHttpExpect(item)}, actual ${matched.length}`
        )
      );
    }
  }
  if (allowUndeclared) {
    return mismatches;
  }
  for (let index = 0; index < effects.http.length; index += 1) {
    if (declared.has(index)) {
      continue;
    }
    const actual = effects.http[index];
    if (actual === undefined) {
      continue;
    }
    mismatches.push(
      miss(
        "http",
        formatHttp(actual),
        "(none)",
        formatHttp(actual),
        `http: undeclared request ${formatHttp(actual)}${remedy("http", "http", "request", false)}`
      )
    );
  }
  return mismatches;
}

function judgeLogs(
  expect: Expect,
  effects: CompleteRecordedEffects,
  allowUndeclared: boolean
): Mismatch[] {
  const expected = expect.logs ?? [];
  const mismatches: Mismatch[] = [];
  const declared = new Set<number>();
  for (const item of expected) {
    const matched = matchIndices(item, effects.logs, logMatches);
    const times = item.times !== undefined ? item.times : 1;
    for (const index of matched) {
      declared.add(index);
    }
    if (matched.length !== times) {
      mismatches.push(
        miss(
          "logs",
          formatLogExpect(item),
          `${times}`,
          `${matched.length}`,
          `logs: expected ${times} line matching ${formatLogExpect(item)}, actual ${matched.length}`
        )
      );
    }
  }
  if (allowUndeclared) {
    return mismatches;
  }
  for (let index = 0; index < effects.logs.length; index += 1) {
    if (declared.has(index)) {
      continue;
    }
    const actual = effects.logs[index];
    if (actual === undefined) {
      continue;
    }
    mismatches.push(
      miss(
        "logs",
        formatLog(actual),
        "(none)",
        formatLog(actual),
        `logs: undeclared line ${formatLog(actual)}${remedy("logs", "logs", "line", expect.logs !== undefined)}`
      )
    );
  }
  return mismatches;
}

function judgeIdentityWrites(
  expect: Expect,
  effects: CompleteRecordedEffects,
  allowUndeclared: boolean
): Mismatch[] {
  const expected = expect.identityWrites ?? [];
  const mismatches: Mismatch[] = [];
  const declared = new Set<number>();
  for (const item of expected) {
    const matched = matchIndices(item, effects.identityWrites, identityWriteMatches);
    const times = item.times !== undefined ? item.times : 1;
    for (const index of matched) {
      declared.add(index);
    }
    if (matched.length !== times) {
      mismatches.push(
        miss(
          "identityWrites",
          formatIdentityWriteExpect(item),
          `${times}`,
          `${matched.length}`,
          `identityWrites: expected ${times} write matching ${formatIdentityWriteExpect(item)}, actual ${matched.length}`
        )
      );
    }
  }
  if (allowUndeclared) {
    return mismatches;
  }
  effects.identityWrites.forEach((actual, index) => {
    if (declared.has(index)) {
      return;
    }
    mismatches.push(
      miss(
        "identityWrites",
        formatIdentityWrite(actual),
        "(none)",
        formatIdentityWrite(actual),
        `identityWrites: undeclared write ${formatIdentityWrite(actual)}${remedy("identityWrites", "identityWrites", "write", false)}`
      )
    );
  });
  return mismatches;
}

export function identityWriteMatches(expected: IdentityWriteExpect, actual: IdentityWriteEffect): boolean {
  return matchesPattern(expected.identity, actual.identity) &&
    matchesPattern(expected.attribute, actual.attribute) &&
    (expected.values === undefined || matchesValue(expected.values, actual.values));
}

function formatIdentityWrite(op: IdentityWriteEffect): string {
  return `${op.identity} ${op.attribute}=${formatValue(op.values)}`;
}

function formatIdentityWriteExpect(item: IdentityWriteExpect): string {
  const values = item.values === undefined ? "" : `=${formatValue(item.values)}`;
  return `${String(item.identity)} ${String(item.attribute)}${values}`;
}

function matchIndices<E, A>(
  expected: E,
  actuals: A[],
  matches: (expected: E, actual: A) => boolean
): number[] {
  const indices: number[] = [];
  for (let index = 0; index < actuals.length; index += 1) {
    const actual = actuals[index];
    if (actual !== undefined && matches(expected, actual)) {
      indices.push(index);
    }
  }
  return indices;
}

/** Also used by the lane diff to identify effects actually declared by a body matcher. */
export function openidmMatches(expected: OpenidmExpect, actual: OpenidmEffect): boolean {
  if (actual.method !== expected.method) {
    return false;
  }
  if (!matchesPattern(expected.resource, actual.resource)) {
    return false;
  }
  if (expected.body !== undefined &&
    (!Object.prototype.hasOwnProperty.call(actual, "body") ||
      !matchesValue(expected.body, actual.body))) {
    return false;
  }
  if (expected.actionName !== undefined) {
    if (actual.actionName === undefined) {
      return false;
    }
    if (!matchesPattern(expected.actionName, actual.actionName)) {
      return false;
    }
  }
  return true;
}

/** Also used by the lane diff to identify effects actually declared by a body matcher. */
export function httpMatches(expected: HttpExpect, actual: HttpEffect): boolean {
  if (!matchesPattern(expected.url, actual.url)) {
    return false;
  }
  if (expected.method !== undefined && actual.method !== expected.method) {
    return false;
  }
  if (expected.body !== undefined &&
    (!Object.prototype.hasOwnProperty.call(actual, "body") ||
      !matchesValue(expected.body, actual.body))) {
    return false;
  }
  return true;
}

function logMatches(expected: LogExpect, actual: LogEffect): boolean {
  if (expected.level !== undefined && actual.level !== expected.level) {
    return false;
  }
  return matchesPattern(expected.message, actual.message);
}

function formatSummary(kase: Case, mismatches: Mismatch[]): string {
  const plural = mismatches.length === 1 ? "" : "es";
  const header = `${JSON.stringify(kase.name)} failed (${mismatches.length} mismatch${plural}):`;
  const body = mismatches
    .map(
      (item) =>
        `${item.message}\n  expected: ${item.expected}\n  actual: ${item.actual}`
    )
    .join("\n");
  return `${header}\n${body}`;
}

function formatOpenidm(op: OpenidmEffect): string {
  const action =
    op.actionName === undefined ? "" : ` action=${formatValue(op.actionName)}`;
  const body = op.body === undefined ? "" : ` body=${formatValue(op.body)}`;
  return `${op.method} ${op.resource}${action}${body}`;
}

function formatOpenidmExpect(item: OpenidmExpect): string {
  const resource =
    typeof item.resource === "string"
      ? item.resource
      : String(item.resource);
  const action =
    item.actionName === undefined
      ? ""
      : ` action=${typeof item.actionName === "string" ? formatValue(item.actionName) : String(item.actionName)}`;
  const body = item.body === undefined ? "" : ` body=${formatValue(item.body)}`;
  return `${item.method} ${resource}${action}${body}`;
}

function formatHttp(op: HttpEffect): string {
  return `${op.method} ${op.url}`;
}

function formatHttpExpect(item: HttpExpect): string {
  const url = typeof item.url === "string" ? item.url : String(item.url);
  const method = item.method === undefined ? "" : `${item.method} `;
  const body = item.body === undefined ? "" : ` body=${formatValue(item.body)}`;
  return `${method}${url}${body}`;
}

function formatLog(op: LogEffect): string {
  return `${op.level} ${formatValue(op.message)}`;
}

function formatLogExpect(item: LogExpect): string {
  const level = item.level === undefined ? "" : `${item.level} `;
  const message =
    typeof item.message === "string"
      ? formatValue(item.message)
      : String(item.message);
  return `${level}${message}`;
}
