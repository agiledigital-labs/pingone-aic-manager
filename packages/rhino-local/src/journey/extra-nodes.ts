/**
 * Built-in node types beyond the collectors and identity nodes in nodes.ts: Data Store Decision, the session
 * and cookie nodes, the one-time-password generator, Retry Limit Decision, Accept Terms and Conditions and the
 * CAPTCHA stub. Each is read from the node JSON as the tenant stores it and measured on a tenant
 * (docs/api/25-journey-runtime.md, "Built-in node types", 2026-11-25).
 */
import { randomInt } from "node:crypto";
import { mergeSharedAttributes } from "./attributes.ts";
import {
  SYSTEM_SESSION_PROPERTIES,
  answerIndex,
  localizedText,
  loginFailure,
  lookupIdentities,
} from "./shared.ts";
import { mintCookie, readCookie } from "./cookie.ts";
import { savedCookie, validateCustomCookie } from "./custom-cookie.ts";
import type { CallbackEffect } from "../case/types.ts";
import { checkWrite } from "../idm/capabilities.ts";
import { validateDeclarations } from "../idm/declarations.ts";
import { isDocument, own, setOwn } from "../idm/document.ts";
import type { IdmEmulator } from "../idm/emulator.ts";
import { POLICY_SOURCE, policyDocument } from "../idm/policy.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { Document } from "../idm/types.ts";
import type { JsonValue } from "../protocol.ts";
import type { NodeResult } from "./nodes.ts";
import { DEVICE_OUTCOMES, DeviceNodes, type DeviceProfiles } from "./device-nodes.ts";
import type { NodeDocument, SessionDelta, TermsAndConditions } from "./types.ts";

/** Outcome vocabularies as `listOutcomes` reports them on the tenant (2026-11-25). */
export const EXTRA_OUTCOMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  DataStoreDecisionNode: ["true", "false"],
  SetSessionPropertiesNode: ["outcome"],
  SetPersistentCookieNode: ["outcome"],
  SetCustomCookieNode: ["outcome"],
  OneTimePasswordGeneratorNode: ["outcome"],
  RetryLimitDecisionNode: ["Retry", "Reject"],
  AcceptTermsAndConditionsNode: ["outcome"],
  "product-CaptchaNode": ["true", "false"],
  AnonymousUserNode: ["outcome"],
  SetSuccessUrlNode: ["outcome"],
  SetFailureUrlNode: ["outcome"],
  SetStateNode: ["outcome"],
  ModifyAuthLevelNode: ["outcome"],
  AuthLevelDecisionNode: ["true", "false"],
  MessageNode: ["true", "false"],
  ValidatedUsernameNode: ["outcome"],
  GetAuthenticatorAppNode: ["outcome"],
  OneTimePasswordCollectorDecisionNode: ["true", "false"],
  PersistentCookieDecisionNode: ["true", "false"],
  // Stubs (below): vocabularies as listOutcomes reports them with the type's template configuration.
  PushWaitNode: ["DONE", "EXITED"],
  PushResultVerifierNode: ["TRUE", "FALSE", "EXPIRED", "WAITING"],
  PushRegistrationNode: ["successOutcome", "failureOutcome", "timeoutOutcome"],
  "product-Saml2Node": ["ACCOUNT_EXISTS", "NO_ACCOUNT"],
  OneTimePasswordSmtpSenderNode: ["outcome"],
  OneTimePasswordSmsSenderNode: ["outcome"],
  DisplayUserNameNode: ["outcome"],
  AnonymousSessionUpgradeNode: ["outcome"],
  RecoveryCodeDisplayNode: ["outcome"],
  PollingWaitNode: ["DONE"],
  PushAuthenticationSenderNode: ["SENT", "NOT_REGISTERED", "SKIPPED"],
  ChoiceCollectorNode: [],
  ...DEVICE_OUTCOMES,
});
export const EXTRA_TYPES: readonly string[] = Object.keys(EXTRA_OUTCOMES);
/**
 * Types whose outcome the harness cannot reproduce: they take it from `JourneyOptions.declaredOutcomes`.
 * Those in `STANDABLE` may; undeclared, they are emulated.
 */
export const STANDABLE: readonly string[] = ["ValidatedUsernameNode", ...Object.keys(DEVICE_OUTCOMES)];
export const STUB_TYPES: readonly string[] = [
  ...STANDABLE,
  "product-CaptchaNode",
  "PushWaitNode",
  "PushResultVerifierNode",
  "PushRegistrationNode",
  "product-Saml2Node",
  "OneTimePasswordSmtpSenderNode",
  "OneTimePasswordSmsSenderNode",
  "DisplayUserNameNode",
  "AnonymousSessionUpgradeNode",
  "RecoveryCodeDisplayNode",
  "PollingWaitNode",
  "PushAuthenticationSenderNode",
];
/** Pure stubs: no behaviour at all, only a declared outcome. */
const PURE_STUBS = STUB_TYPES.filter(
  (type) => type !== "product-CaptchaNode" && !STANDABLE.includes(type),
);
/** Vocabularies that depend on the node's configuration, measured with `listOutcomes` (2026-11-25). */
export function extraOutcomes(type: string, node: NodeDocument): readonly string[] | undefined {
  if (type === "ChoiceCollectorNode")
    return Array.isArray(node.choices)
      ? [...new Set(node.choices.filter((c): c is string => typeof c === "string"))]
      : [];
  if (type === "PollingWaitNode") return node.exitable === true ? ["DONE", "EXITED"] : ["DONE"];
  if (type === "PushAuthenticationSenderNode")
    return node.mandatory === true
      ? ["SENT", "NOT_REGISTERED"]
      : ["SENT", "NOT_REGISTERED", "SKIPPED"];
  return undefined;
}

const SOURCE = "docs/api/25-journey-runtime.md (built-in node types, 2026-11-25)";
const USERNAME_SOURCE = "docs/api/25-journey-runtime.md (Validated Username, 2026-12-24)";
const PAGE_CHILD_SOURCE = "docs/api/25-journey-runtime.md (Nodes as Page children, 2026-11-25)";
const APP_MESSAGE = "Get the app from the {{appleLink}} or on {{googleLink}}";
const APPLE_LINK = "https://apps.apple.com/app/pingid/id891247102";
const GOOGLE_LINK = "https://play.google.com/store/apps/details?id=prod.com.pingidentity.pingid";
const COOKIE_SOURCE = "docs/api/25-journey-runtime.md (Persistent cookie value, 2026-11-25)";

/** An ESV placeholder, `&{esv.<name>}` or `&{esv.<name>|<default>}`: a name before any pipe. */
export const ESV_PLACEHOLDER = /&\{esv\.([^}|]+)(?:\|[^}]*)?\}/;

/** A node configuration the tenant refuses at write time; the emulator refuses it when the config loads. */
export function validateExtraNode(type: string, node: NodeDocument): void {
  // UNMEASURED: whether the tenant accepts an ESV-backed length (`{"$int": "&{esv.…}"}`, as it
  // does for retryLimit) was never tried; the emulator refuses it as not modelled. Only a real
  // placeholder is that form: a literal `{"$int": "7"}` is not a number, and keeps the number refusal.
  if (type === "OneTimePasswordGeneratorNode" && node.length !== undefined) {
    if (
      isDocument(node.length) &&
      typeof node.length.$int === "string" &&
      ESV_PLACEHOLDER.test(node.length.$int)
    )
      throw new RangeError(
        "Not modelled by the emulator: OneTimePasswordGeneratorNode length as an ESV placeholder (whether the tenant accepts one is unmeasured)",
      );
    if (typeof node.length !== "number" || !Number.isInteger(node.length) || node.length < 6)
      throw new RangeError(
        "400 Data validation failed for the attribute, One Time Password Length",
      );
  }
  // `{"$int": "&{esv.…}"}` is how the tenant stores an ESV-backed limit; it resolves at run time.
  if (
    type === "RetryLimitDecisionNode" &&
    node.retryLimit !== undefined &&
    !(isDocument(node.retryLimit) && typeof node.retryLimit.$int === "string")
  ) {
    if (
      typeof node.retryLimit !== "number" ||
      !Number.isInteger(node.retryLimit) ||
      node.retryLimit < 1
    )
      throw new RangeError(
        "400 Data validation failed for the attribute, Retry Limit. Reason: The value must be greater than zero",
      );
  }
  if (type === "SetCustomCookieNode") validateCustomCookie(node);
  if (type === "SetFailureUrlNode" && node.failureUrl === "")
    throw new RangeError("400 Values for Failure URL is required.");
  if (type === "SetSessionPropertiesNode") {
    const props = node.properties;
    const named = isDocument(props) ? Object.keys(props) : [];
    if (!named.length && node.maxSessionTime === undefined && node.maxIdleTime === undefined)
      throw new RangeError(
        "400 Invalid config: At least one of the following properties must be set: properties, maxSessionTime, maxIdleTime",
      );
    if (named.some((key) => SYSTEM_SESSION_PROPERTIES.includes(key)))
      throw new RangeError(
        `400 Invalid config: Provided properties cannot include system session properties: [${SYSTEM_SESSION_PROPERTIES.join(", ")}]`,
      );
  }
}

/** A failed requirement as the text AM sends: JSON with a space inside every bracket. */
function spacedJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[ ${value.map(spacedJson).join(", ")} ]`;
  if (isDocument(value))
    return `{ ${Object.entries(value).map(([key, one]) => `${JSON.stringify(key)}: ${spacedJson(one as JsonValue)}`).join(", ")} }`;
  return JSON.stringify(value);
}

export type ExtraContext = {
  idm: IdmEmulator;
  evidence: Evidence;
  missing: (name: string) => never;
  now: () => number;
  terms?: TermsAndConditions;
  /** The device profiles AM holds, by user `_id`. */
  devices: DeviceProfiles;
  /** The outcome declared for this visit to the node. */
  declared?: (nodeId: string, visits: number) => string | undefined;
};

export class ExtraNodes {
  private readonly ctx: ExtraContext;
  private readonly devices: DeviceNodes;
  constructor(ctx: ExtraContext) {
    this.ctx = ctx;
    this.devices = new DeviceNodes(ctx);
  }

  /** Records by exact attribute value, through IDM's internal view (Data Store reads the password). */
  private query(resource: string, attribute: string, value: string): Promise<Document[]> {
    return lookupIdentities(this.ctx.idm, this.ctx.evidence, this.ctx.missing, {
      resource,
      attribute,
      value,
      fields: "_id,userName,password,accountStatus",
      journey: false,
    });
  }

  private async dataStore(
    shared: Document,
    transient: Document,
    resource: string,
  ): Promise<NodeResult> {
    const { evidence } = this.ctx;
    // Measured: the username is read from shared state only (a transient username aborts), the password from
    // either bucket; a missing one aborts the journey instead of taking the false outcome.
    const username = own(shared, "username");
    const password = Object.hasOwn(transient, "password")
      ? transient.password
      : own(shared, "password");
    evidence.measured(
      "DataStoreDecisionNode reads shared username (a transient-only username aborts with 401 Login failure) and a password from either bucket",
      SOURCE,
    );
    if (username === undefined || password === undefined)
      return {
        outcome: null,
        callbacks: [],
        abort: loginFailure(),
      };
    if (typeof username !== "string" || typeof password !== "string")
      this.ctx.missing("DataStoreDecisionNode with a non-string username or password");
    if (username === "") this.ctx.missing("DataStoreDecisionNode with an empty username");
    const matches = await this.query(resource, "userName", username);
    if (matches.length > 1)
      this.ctx.missing("DataStoreDecisionNode lookup matched multiple records");
    evidence.measured(
      "DataStoreDecisionNode matches userName case-insensitively on the tree identity resource only (a mail address is not a username) and writes no state",
      SOURCE,
    );
    const user = matches[0];
    if (!user) return { outcome: "false", callbacks: [] };
    evidence.measured(
      "DataStoreDecisionNode does not read accountStatus: any status, in any case, takes the password verdict",
      "docs/api/25-journey-runtime.md (DataStoreDecisionNode and accountStatus, 2026-11-25)",
    );
    if (typeof user.password !== "string")
      this.ctx.missing("DataStoreDecisionNode over a user with no password");
    evidence.measured(
      "DataStoreDecisionNode takes false for a wrong, empty or unknown-user password and true for the user's own",
      SOURCE,
    );
    return {
      outcome: this.ctx.idm.verifyPassword(user.password, password) ? "true" : "false",
      callbacks: [],
    };
  }

  private sessionProperties(config: NodeDocument): NodeResult {
    const { evidence } = this.ctx;
    const delta: SessionDelta = {};
    const props = config.properties;
    if (props !== undefined) {
      if (!isDocument(props)) this.ctx.missing("SetSessionPropertiesNode properties configuration");
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(props)) {
        if (typeof value !== "string")
          this.ctx.missing(`SetSessionPropertiesNode property value type: ${key}`);
        out[key] = value;
      }
      if (Object.keys(out).length) delta.properties = out;
    }
    for (const key of ["maxIdleTime", "maxSessionTime"] as const) {
      const value = config[key];
      if (value === undefined) continue;
      if (typeof value !== "number")
        this.ctx.missing(`SetSessionPropertiesNode ${key} configuration`);
      delta[key] = value;
    }
    evidence.measured(
      "SetSessionPropertiesNode adds each configured property to the session, and maxIdleTime / maxSessionTime (minutes) set its expirations",
      SOURCE,
    );
    return { outcome: "outcome", callbacks: [], session: delta };
  }

  /** The configured persistent cookie name, else the node's documented default (assumed). */
  private cookieName(config: NodeDocument, type: string): string {
    if (typeof config.persistentCookieName === "string") return config.persistentCookieName;
    this.ctx.evidence.assumed(
      `${type} with no persistentCookieName configured uses "session-jwt" (the node's documented default)`,
    );
    return "session-jwt";
  }

  private persistentCookie(config: NodeDocument, shared: Document): NodeResult {
    const { evidence } = this.ctx;
    const name = this.cookieName(config, "SetPersistentCookieNode");
    if (typeof config.maxLife !== "number")
      evidence.assumed(
        "SetPersistentCookieNode with no maxLife configured uses 5 hours (the node's documented default)",
      );
    const maxLife = typeof config.maxLife === "number" ? config.maxLife : 5;
    const sameSite = typeof config.sameSite === "string" ? config.sameSite.toLowerCase() : "lax";
    if (!["lax", "strict", "none"].includes(sameSite))
      this.ctx.missing(`SetPersistentCookieNode sameSite: ${sameSite}`);
    const key =
      typeof config.hmacSigningKey === "string" && config.hmacSigningKey !== ""
        ? config.hmacSigningKey
        : undefined;
    if (key === undefined) {
      if (typeof config.secretLabelIdentifier === "string" && config.secretLabelIdentifier !== "")
        this.ctx.missing("SetPersistentCookieNode signing through a secret label");
      evidence.measured(
        "SetPersistentCookieNode with no signing key configured fails the journey with an empty 500",
        SOURCE,
      );
      return {
        outcome: null,
        callbacks: [],
        abort: { status: 500, body: null, rawBody: "" },
      };
    }
    // A cookie minted with no user names nobody; what the tenant does then is unmeasured.
    if (typeof shared.username !== "string" || shared.username === "")
      this.ctx.missing("SetPersistentCookieNode with no shared username");
    const now = this.ctx.now();
    const value = mintCookie(
      {
        sub: shared.username,
        iat: Math.floor(now / 1000),
        exp: Math.floor(now / 1000) + Math.round(maxLife * 3600),
      },
      key,
    );
    evidence.measured(
      "SetPersistentCookieNode's value is an HS256 JWS (typ JWT, cty JWT) over a five-part encrypted JWE; the emulator's inner part is its own A128CBC-HS256 seal over sub, iat and exp, which are the emulator's claim names (the tenant's are unreadable)",
      COOKIE_SOURCE,
    );
    evidence.assumed(
      "SetPersistentCookieNode idleTimeout has no measured effect and is not modelled",
    );
    evidence.measured(
      "SetPersistentCookieNode sets a cookie named persistentCookieName expiring maxLife hours ahead, Path=/, the tenant's Domain, always Secure, HttpOnly per useHttpOnlyCookie, SameSite as configured",
      SOURCE,
    );
    evidence.assumed(
      "SetPersistentCookieNode's Domain is the tenant host exactly; doc 25 records the tenant Domain, not its spelling",
    );
    return {
      outcome: "outcome",
      callbacks: [],
      session: {
        cookie: {
          name,
          value,
          expires: new Date(now + maxLife * 3600_000).toUTCString(),
          path: "/",
          secure: true,
          httpOnly: config.useHttpOnlyCookie !== false,
          sameSite: sameSite as "lax" | "strict" | "none",
        },
      },
    };
  }

  private otp(config: NodeDocument, shared: Document): NodeResult {
    const length = typeof config.length === "number" ? config.length : 8;
    this.ctx.evidence.measured(
      "OneTimePasswordGeneratorNode writes shared oneTimePassword (digits, leading zeros kept, length 6 to 8) and oneTimePasswordTimestamp (epoch seconds, a number); a length of 9 or more fails the journey with 401 Login failure",
      SOURCE,
    );
    if (length > 8)
      return {
        outcome: null,
        callbacks: [],
        abort: loginFailure(),
      };
    let digits = "";
    for (let i = 0; i < length; i++) digits += String(randomInt(10));
    setOwn(shared, "oneTimePassword", digits);
    setOwn(shared, "oneTimePasswordTimestamp", Math.floor(this.ctx.now() / 1000));
    return { outcome: "outcome", callbacks: [] };
  }

  private retryLimit(config: NodeDocument, shared: Document, id: string): NodeResult {
    const limit = typeof config.retryLimit === "number" ? config.retryLimit : 3;
    const key = `${id}.retryCount`;
    const seen = own(shared, key);
    if (seen !== undefined && typeof seen !== "number")
      this.ctx.missing("RetryLimitDecisionNode non-numeric retryCount");
    const count = seen ?? 0;
    this.ctx.evidence.measured(
      "RetryLimitDecisionNode counts visits in shared <nodeId>.retryCount, takes Retry for the first retryLimit visits and Reject after, leaving the count at the limit",
      SOURCE,
    );
    this.ctx.evidence.measured(
      "RetryLimitDecisionNode incrementUserAttributeOnFailure changed no IDM-visible attribute of the identified user",
      SOURCE,
    );
    if (count >= limit) return { outcome: "Reject", callbacks: [] };
    setOwn(shared, key, count + 1);
    return { outcome: "Retry", callbacks: [] };
  }

  private terms(shared: Document, submitted: CallbackEffect[]): NodeResult {
    const { terms, evidence } = this.ctx;
    if (!terms)
      this.ctx.missing("AcceptTermsAndConditionsNode needs JourneyOptions.termsAndConditions");
    const callback = (): CallbackEffect => ({
      type: "TermsAndConditionsCallback",
      version: terms.version,
      terms: terms.terms,
      createDate: terms.createDate,
    });
    evidence.measured(
      "AcceptTermsAndConditionsNode sends one TermsAndConditionsCallback (version, terms, createDate) whose input starts false, and sends it again on any answer but true",
      SOURCE,
    );
    if (!submitted.length) return { outcome: null, callbacks: [callback()] };
    const answer = submitted.length === 1 ? submitted[0] : undefined;
    if (answer?.type !== "TermsAndConditionsCallback")
      this.ctx.missing("AcceptTermsAndConditionsNode callback submission");
    const value = answer.value;
    if (value === false || value === "false" || value === "")
      return { outcome: null, callbacks: [callback()] };
    if (value !== true && value !== "true")
      this.ctx.missing(`AcceptTermsAndConditionsNode answer: ${JSON.stringify(value)}`);
    const accepted = new Date(this.ctx.now()).toISOString().replace("Z", "000000Z");
    setOwn(
      shared,
      "termsAccepted",
      `{ "acceptDate": "${accepted}", "termsVersion": "${terms.version}" }`,
    );
    setOwn(shared, "termsVersion", terms.version);
    evidence.measured(
      "AcceptTermsAndConditionsNode accepts true or the string true and writes shared termsAccepted (a JSON string of acceptDate and termsVersion) and termsVersion",
      SOURCE,
    );
    evidence.assumed(
      "AcceptTermsAndConditionsNode acceptDate carries milliseconds then zeros; the tenant's nanoseconds are not reproducible",
    );
    return { outcome: "outcome", callbacks: [] };
  }

  /**
   * CAPTCHA verification calls the provider, which the harness cannot reproduce, so the callback is measured and
   * the verdict is declared by the caller. A tenant given a rejected response ends the journey with 401.
   */
  private captcha(config: NodeDocument, id: string, submitted: CallbackEffect[], visits: number): NodeResult {
    const { evidence } = this.ctx;
    if (config.reCaptchaV3 !== undefined && typeof config.reCaptchaV3 !== "boolean")
      this.ctx.missing("product-CaptchaNode reCaptchaV3 configuration");
    for (const key of ["siteKey", "apiUri", "divClass"] as const)
      if (typeof config[key] !== "string")
        this.ctx.missing(`product-CaptchaNode ${key} configuration`);
    if (typeof config.disableSubmission !== "boolean")
      this.ctx.missing("product-CaptchaNode disableSubmission configuration");
    evidence.measured(
      "product-CaptchaNode sends one ReCaptchaCallback (recaptchaSiteKey, captchaApiUri, captchaDivClass, reCaptchaV3, disableSubmission from the node) with an empty string input",
      SOURCE,
    );
    if (!submitted.length)
      return {
        outcome: null,
        callbacks: [
          {
            type: "ReCaptchaCallback",
            recaptchaSiteKey: config.siteKey as string,
            captchaApiUri: config.apiUri as string,
            captchaDivClass: config.divClass as string,
            reCaptchaV3: config.reCaptchaV3 === true,
            disableSubmission: config.disableSubmission,
          },
        ],
      };
    if (submitted.length !== 1 || submitted[0]?.type !== "ReCaptchaCallback")
      this.ctx.missing("product-CaptchaNode callback submission");
    // Measured with reCaptchaV3 true and false: an empty token fails the journey 401 Login failure,
    // a non-empty one the provider rejects takes false (doc 25, CAPTCHA, 2026-11-25).
    if (submitted[0]?.value === "") {
      evidence.measured(
        "product-CaptchaNode with an empty token fails the journey with 401 Login failure, with reCaptchaV3 true or false",
        "docs/api/25-journey-runtime.md (CAPTCHA, 2026-11-25)",
      );
      return {
        outcome: null,
        callbacks: [],
        abort: loginFailure(),
      };
    }
    const outcome = this.ctx.declared?.(id, visits);
    if (outcome === undefined)
      this.ctx.missing(
        "product-CaptchaNode verification outcome; declare it in JourneyOptions.declaredOutcomes",
      );
    evidence.assumed(`declared by test: product-CaptchaNode/${id} -> ${outcome}`);
    return { outcome, callbacks: [], declared: true };
  }

  private anonymous(config: NodeDocument, shared: Document): NodeResult {
    const name = config.anonymousUserName === undefined ? "anonymous" : config.anonymousUserName;
    if (typeof name !== "string") this.ctx.missing("AnonymousUserNode anonymousUserName type");
    setOwn(shared, "username", name);
    this.ctx.evidence.measured(
      "AnonymousUserNode writes shared username as anonymousUserName (default anonymous), and a journey ending there succeeds",
      SOURCE,
    );
    return { outcome: "outcome", callbacks: [] };
  }

  private successUrl(config: NodeDocument, shared: Document): NodeResult {
    if (config.successUrl !== undefined && typeof config.successUrl !== "string")
      this.ctx.missing("SetSuccessUrlNode successUrl type");
    setOwn(shared, "successUrl", config.successUrl ?? null);
    this.ctx.evidence.measured(
      "SetSuccessUrlNode writes shared successUrl, which the success response carries; with none configured the response says null",
      SOURCE,
    );
    return { outcome: "outcome", callbacks: [] };
  }

  private failureUrl(config: NodeDocument, shared: Document): NodeResult {
    if (config.failureUrl === undefined) {
      setOwn(shared, "failureUrl", null);
      this.ctx.evidence.measured(
        "SetFailureUrlNode with no URL configured writes shared failureUrl null, over an earlier node's URL",
        "docs/api/25-journey-runtime.md (Failure URL, 2026-12-24)",
      );
      return { outcome: "outcome", callbacks: [] };
    }
    if (typeof config.failureUrl !== "string")
      this.ctx.missing("SetFailureUrlNode failureUrl type");
    setOwn(shared, "failureUrl", config.failureUrl);
    this.ctx.evidence.measured(
      "SetFailureUrlNode writes shared failureUrl, which the 401 body of a journey that reaches Failure carries",
      "docs/api/25-journey-runtime.md (Failure URL, 2026-12-24)",
    );
    return { outcome: "outcome", callbacks: [] };
  }

  private setState(config: NodeDocument, shared: Document): NodeResult {
    const attributes = config.attributes;
    if (attributes !== undefined && !isDocument(attributes))
      this.ctx.missing("SetStateNode attributes configuration");
    for (const [key, value] of Object.entries(attributes ?? {})) {
      if (typeof value !== "string") this.ctx.missing(`SetStateNode attribute value type: ${key}`);
      setOwn(shared, key, value);
    }
    this.ctx.evidence.measured(
      "SetStateNode writes each configured attribute to shared state as the literal string (no ${...} expansion), overwriting an existing key",
      SOURCE,
    );
    return { outcome: "outcome", callbacks: [] };
  }

  private authLevel(config: NodeDocument, shared: Document, decide: boolean): NodeResult {
    const level = shared.authLevel;
    if (typeof level !== "number") this.ctx.missing("authLevel that is not a number");
    const key = decide ? "authLevelRequirement" : "authLevelIncrement";
    const amount = config[key] === undefined ? 0 : config[key];
    if (typeof amount !== "number") this.ctx.missing(`${key} configuration`);
    if (!decide) {
      setOwn(shared, "authLevel", level + amount);
      this.ctx.evidence.measured(
        "ModifyAuthLevelNode adds authLevelIncrement (negative allowed) to the numeric shared authLevel",
        SOURCE,
      );
      return { outcome: "outcome", callbacks: [] };
    }
    this.ctx.evidence.measured(
      "AuthLevelDecisionNode takes true when shared authLevel is at least authLevelRequirement, else false",
      SOURCE,
    );
    return { outcome: level >= amount ? "true" : "false", callbacks: [] };
  }

  /**
   * A node's localized text: one entry was measured for MessageNode and GetAuthenticatorAppNode;
   * with several, the Page header's measured rule (en, else refuse) is assumed to carry over.
   */
  private localized(
    config: NodeDocument,
    type: string,
    key: string,
    fallback: string,
    acceptLanguage: boolean,
  ): string {
    const map = config[key];
    if (map === undefined) return fallback;
    if (!isDocument(map)) this.ctx.missing(`${type} ${key} configuration`);
    if (Object.keys(map).length > 1)
      this.ctx.evidence.assumed(
        `${type} with several locales shows the en entry, as a Page header does; measured with one locale only`,
      );
    return (
      localizedText(map, `${type} ${key}`, this.ctx.missing, acceptLanguage) ?? fallback
    );
  }

  private message(
    config: NodeDocument,
    submitted: CallbackEffect[],
    acceptLanguage: boolean,
  ): NodeResult {
    const text = (key: string, fallback: string): string =>
      this.localized(config, "MessageNode", key, fallback, acceptLanguage);
    this.ctx.evidence.measured(
      'MessageNode sends a TextOutputCallback (messageType "0") and a ConfirmationCallback (options yes then no, default option 1); answer 0 takes true, any other index false; no state is written',
      SOURCE,
    );
    if (!submitted.length)
      return {
        outcome: null,
        callbacks: [
          {
            type: "TextOutputCallback",
            message: text("message", "Default message"),
            messageType: "0",
          },
          {
            type: "ConfirmationCallback",
            prompt: "",
            messageType: 0,
            options: [text("messageYes", "Yes"), text("messageNo", "No")],
            optionType: -1,
            defaultOption: 1,
          },
        ],
      };
    const answer = submitted.length === 2 ? submitted[1] : undefined;
    if (answer?.type !== "ConfirmationCallback")
      this.ctx.missing("MessageNode callback submission");
    const index = answerIndex(answer.value, "MessageNode", this.ctx.missing);
    if (typeof index !== "number" || !Number.isInteger(index))
      this.ctx.missing(`MessageNode answer: ${JSON.stringify(answer.value)}`);
    return { outcome: index === 0 ? "true" : "false", callbacks: [] };
  }

  /**
   * Measured standing alone and as a Page child (doc 25, "Nodes as Page children", 2026-11-25): a
   * TextOutputCallback of type "4" (a script) holding the message, then a ConfirmationCallback with the one
   * continue option; any answer takes the one outcome and no state is written.
   */
  private getAuthenticatorApp(
    config: NodeDocument,
    submitted: CallbackEffect[],
    acceptLanguage: boolean,
  ): NodeResult {
    const first = (key: string, fallback: string): string =>
      this.localized(config, "GetAuthenticatorAppNode", key, fallback, acceptLanguage);
    const link = (key: "appleLink" | "googleLink", fallback: string): string => {
      const value = config[key] === undefined ? fallback : config[key];
      if (typeof value !== "string" || /['"\\\s]/.test(value))
        this.ctx.missing(`GetAuthenticatorAppNode ${key} that is not a plain URL`);
      return value;
    };
    const template = first("message", APP_MESSAGE);
    if (/\{\{(?!appleLink\}\}|googleLink\}\})/.test(template) || /["\\\r\n]/.test(template))
      this.ctx.missing("GetAuthenticatorAppNode message with a wildcard other than the two links, or a quote, backslash or line break");
    const html = template
      .replaceAll("{{appleLink}}", `<a target='_blank' href='${link("appleLink", APPLE_LINK)}'>Apple App Store</a>`)
      .replaceAll("{{googleLink}}", `<a target='_blank' href='${link("googleLink", GOOGLE_LINK)}'>Google Play Store</a>`);
    this.ctx.evidence.measured(
      'GetAuthenticatorAppNode sends a TextOutputCallback (messageType "4") of the script document.getElementById("callback_0").innerHTML="<center>…</center>" with {{appleLink}} and {{googleLink}} expanded to anchors labelled Apple App Store and Google Play Store, and a ConfirmationCallback with the one continueLabel option; any answer takes outcome and no state is written',
      PAGE_CHILD_SOURCE,
    );
    this.ctx.evidence.assumed(
      "GetAuthenticatorAppNode's {{appleLabel}} and {{googleLabel}} wildcards are unmeasured",
    );
    if (!submitted.length)
      return {
        outcome: null,
        callbacks: [
          {
            type: "TextOutputCallback",
            message: `document.getElementById("callback_0").innerHTML="<center>${html}</center>"`,
            messageType: "4",
          },
          {
            type: "ConfirmationCallback",
            prompt: "",
            messageType: 0,
            options: [first("continueLabel", "Continue")],
            optionType: -1,
            defaultOption: 0,
          },
        ],
      };
    const answer = submitted.length === 2 ? submitted[1] : undefined;
    if (answer?.type !== "ConfirmationCallback" || typeof answer.value !== "number")
      this.ctx.missing("GetAuthenticatorAppNode callback submission");
    return { outcome: "outcome", callbacks: [] };
  }

  private choice(config: NodeDocument, submitted: CallbackEffect[]): NodeResult {
    const choices = config.choices;
    if (!Array.isArray(choices) || !choices.length || choices.some((c) => typeof c !== "string"))
      this.ctx.missing("ChoiceCollectorNode choices configuration");
    const list = choices as string[];
    this.ctx.evidence.measured(
      "ChoiceCollectorNode sends one ChoiceCallback (prompt, choices, defaultChoice index; 0 when the default is absent or not a choice) and takes the outcome named by the answered index; an index outside the list, or no prompt, fails the journey with 401 Login failure; no state is written",
      SOURCE,
    );
    if (typeof config.prompt !== "string")
      return { outcome: null, callbacks: [], abort: loginFailure() };
    if (!submitted.length) {
      const preferred =
        typeof config.defaultChoice === "string" ? list.indexOf(config.defaultChoice) : -1;
      return {
        outcome: null,
        callbacks: [
          {
            type: "ChoiceCallback",
            prompt: config.prompt,
            choices: list,
            defaultChoice: Math.max(preferred, 0),
          },
        ],
      };
    }
    const answer = submitted.length === 1 ? submitted[0] : undefined;
    if (answer?.type !== "ChoiceCallback")
      this.ctx.missing("ChoiceCollectorNode callback submission");
    const index = answerIndex(answer.value, "ChoiceCollectorNode", this.ctx.missing);
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= list.length)
      return { outcome: null, callbacks: [], abort: loginFailure() };
    return { outcome: list[index] ?? null, callbacks: [] };
  }

  private validatedUsername(
    config: NodeDocument,
    shared: Document,
    id: string,
    submitted: CallbackEffect[],
    resource: string,
    visits: number,
  ): NodeResult {
    // A declared outcome stands in for the node, as it had to before validation was emulated.
    const outcome = this.ctx.declared?.(id, visits);
    if (outcome !== undefined) {
      this.ctx.evidence.assumed(`declared by test: ValidatedUsernameNode/${id} -> ${outcome}`);
      return { outcome, callbacks: [], declared: true };
    }
    const validate = config.validateInput === undefined ? false : config.validateInput;
    const attribute = config.usernameAttribute;
    if (typeof validate !== "boolean" || typeof attribute !== "string" || !attribute || attribute.includes("/"))
      this.ctx.missing("ValidatedUsernameNode configuration");
    const [answer] = submitted;
    if (submitted.length > 1 || (answer && typeof answer.value !== "string" && answer.value !== null))
      this.ctx.missing("ValidatedUsernameNode callback submission");
    if (validate) {
      const again = this.checkUsername(attribute, resource, answer);
      if (again) return again;
    } else {
      this.ctx.evidence.measured(
        "ValidatedUsernameNode with validateInput false or absent sends a NameCallback (prompt User Name), and with false accepts any answer",
        USERNAME_SOURCE,
      );
      if (answer && config.validateInput === undefined)
        this.ctx.evidence.assumed("ValidatedUsernameNode without validateInput takes an answer as one with validateInput false does");
      if (!answer)
        return { outcome: null, callbacks: [{ type: "NameCallback", prompt: "User Name" }] };
      if (answer.type !== "NameCallback")
        this.ctx.missing("ValidatedUsernameNode callback submission");
      if (answer.value === null) {
        this.ctx.evidence.measured("a null answering an unvalidated username fails the journey with 401 Login failure", USERNAME_SOURCE);
        return { outcome: null, callbacks: [], abort: loginFailure() };
      }
    }
    const value = answer!.value;
    if (typeof value !== "string")
      this.ctx.missing("ValidatedUsernameNode with a null answer that fails no policy");
    if (value !== "") {
      const attributes = own(shared, "objectAttributes");
      if (typeof attributes === "string" || Array.isArray(attributes)) {
        this.ctx.evidence.measured(
          "ValidatedUsernameNode over a shared objectAttributes that is a string or a list fails the journey with 401 Login failure",
          USERNAME_SOURCE,
        );
        return { outcome: null, callbacks: [], abort: loginFailure() };
      }
      setOwn(shared, "username", value);
      mergeSharedAttributes(shared, { [attribute]: value }, "ValidatedUsernameNode", this.ctx.missing);
    }
    this.ctx.evidence.measured(
      "ValidatedUsernameNode writes an accepted answer to shared username and, beside the keys already there, to shared objectAttributes under usernameAttribute; an accepted empty answer writes nothing",
      USERNAME_SOURCE,
    );
    return { outcome: "outcome", callbacks: [] };
  }

  /** The validated callback to send, first or again; undefined once an answer passes. */
  private checkUsername(
    attribute: string,
    resource: string,
    answer: CallbackEffect | undefined,
  ): NodeResult | undefined {
    const { evidence, idm } = this.ctx;
    // As before any IDM request: with a declaration AIC refuses, it serves some earlier schema.
    validateDeclarations(idm.config, evidence);
    const type = resource.startsWith("managed/")
      ? idm.config.managedType(resource.slice("managed/".length))
      : undefined;
    if (!type) this.ctx.missing(`ValidatedUsernameNode schema: ${resource}`);
    if (!Object.hasOwn(type.schema.properties, attribute)) {
      evidence.measured(
        "ValidatedUsernameNode with validateInput true fails the journey with 401 Login failure when the schema has no such property",
        USERNAME_SOURCE,
      );
      return { outcome: null, callbacks: [], abort: loginFailure() };
    }
    const unmodelled = (reason: string): never =>
      this.ctx.missing(
        `ValidatedUsernameNode validateInput: true: ${reason}, which was not measured; JourneyOptions.declaredOutcomes can stand in for the node`,
      );
    const prompt = type.schema.properties[attribute]!.title;
    if (typeof prompt !== "string") unmodelled(`${attribute} has no title`);
    // The declarations an IDM write of the property faults for are no better known here.
    checkWrite(type, { [attribute]: "" }, [attribute], evidence);
    const policies = policyDocument(type, attribute);
    if (typeof policies === "string") unmodelled(policies);
    evidence.measured(
      "ValidatedUsernameNode with validateInput true sends a ValidatedCreateUsernameCallback (the property's policies, failedPolicies, validateOnly, its title as the prompt) and sends it again, with the answer in its input, for an answer that fails a policy or only asks to be validated",
      USERNAME_SOURCE,
    );
    evidence.measured("ValidatedUsernameNode reads the schema of its own tree's identityResource, an inner tree's included", USERNAME_SOURCE);
    const callback = (value: string | null, failed: readonly JsonValue[], validateOnly: boolean): NodeResult => ({
      outcome: null,
      callbacks: [
        {
          type: "ValidatedCreateUsernameCallback",
          policies: policies as Document,
          failedPolicies: failed.map(spacedJson),
          validateOnly,
          prompt: prompt as string,
          value,
        },
      ],
    });
    if (!answer) return callback("", [], false);
    if (answer.type !== "ValidatedCreateUsernameCallback" || typeof answer.validateOnly !== "boolean")
      this.ctx.missing("ValidatedUsernameNode callback submission");
    const value = answer.value as string | null;
    const verdict = idm.judgeNewValue(type, attribute, value);
    if (verdict.kind === "fault") return unmodelled(verdict.reason);
    for (const behavior of verdict.measured) evidence.measured(behavior, POLICY_SOURCE);
    for (const behavior of verdict.assumed) evidence.assumed(behavior);
    return answer.validateOnly || verdict.failed.length
      ? callback(value, verdict.failed, answer.validateOnly)
      : undefined;
  }

  private otpCollector(
    config: NodeDocument,
    shared: Document,
    submitted: CallbackEffect[],
  ): NodeResult {
    const expiry = config.passwordExpiryTime === undefined ? 5 : config.passwordExpiryTime;
    if (typeof expiry !== "number") this.ctx.missing("passwordExpiryTime configuration");
    this.ctx.evidence.measured(
      "OneTimePasswordCollectorDecisionNode sends a PasswordCallback (prompt One Time Password), re-sends on an empty answer, and takes true only for the shared oneTimePassword answered within passwordExpiryTime minutes of oneTimePasswordTimestamp; a wrong, expired or absent password is false",
      SOURCE,
    );
    this.ctx.evidence.assumed(
      "OneTimePasswordCollectorDecisionNode's expiry boundary (exactly passwordExpiryTime minutes) is unmeasured",
    );
    if (!submitted.length)
      return {
        outcome: null,
        callbacks: [{ type: "PasswordCallback", prompt: "One Time Password" }],
      };
    const answer = submitted.length === 1 ? submitted[0] : undefined;
    if (answer?.type !== "PasswordCallback" || typeof answer.value !== "string")
      this.ctx.missing("OneTimePasswordCollectorDecisionNode callback submission");
    if (answer.value === "")
      return {
        outcome: null,
        callbacks: [{ type: "PasswordCallback", prompt: "One Time Password" }],
      };
    const otp = own(shared, "oneTimePassword");
    const stamp = own(shared, "oneTimePasswordTimestamp");
    const fresh = typeof stamp === "number" && this.ctx.now() / 1000 - stamp <= expiry * 60;
    if (typeof otp === "string" && otp === answer.value && fresh) {
      // Doc 25 (2026-11-25): a right answer consumes the password, both shared keys are gone afterwards;
      // a wrong one leaves them. What an expired right answer leaves is unmeasured and left as it is.
      this.ctx.evidence.measured(
        "OneTimePasswordCollectorDecisionNode removes shared oneTimePassword and oneTimePasswordTimestamp when it takes true; a wrong answer leaves them",
        SOURCE,
      );
      delete shared.oneTimePassword;
      delete shared.oneTimePasswordTimestamp;
      return { outcome: "true", callbacks: [] };
    }
    return { outcome: "false", callbacks: [] };
  }

  private async persistentCookieDecision(
    config: NodeDocument,
    shared: Document,
    resource: string,
    cookies: Readonly<Record<string, string>> | undefined,
  ): Promise<NodeResult> {
    const { evidence } = this.ctx;
    if (config.enforceClientIp === true)
      this.ctx.missing("PersistentCookieDecisionNode enforceClientIp: true");
    const name = this.cookieName(config, "PersistentCookieDecisionNode");
    const key =
      typeof config.hmacSigningKey === "string" && config.hmacSigningKey !== ""
        ? config.hmacSigningKey
        : undefined;
    if (key === undefined) this.ctx.missing("PersistentCookieDecisionNode without hmacSigningKey");
    evidence.measured(
      "PersistentCookieDecisionNode takes false for no cookie, another signing key, another cookie name or an altered cookie, aborts with 401 for a value that is not a JWT, and on true writes shared username",
      SOURCE,
    );
    const value = cookies?.[name];
    if (value === undefined) return { outcome: "false", callbacks: [] };
    const reading = readCookie(value, key);
    evidence.measured(
      "PersistentCookieDecisionNode: a value with no dot (or empty), or whose signed payload has none, aborts with 401; two parts, another signing key, or an inner part that does not open take false; the inner part, not the signing key, names the user",
      COOKIE_SOURCE,
    );
    if (reading.kind === "unmeasured")
      this.ctx.missing(`PersistentCookieDecisionNode over ${reading.what}`);
    if (reading.kind === "abort")
      return { outcome: null, callbacks: [], abort: loginFailure() };
    if (reading.kind === "false") return { outcome: "false", callbacks: [] };
    const claims = reading.claims;
    if (claims.sub === null) return { outcome: "false", callbacks: [] };
    evidence.assumed(
      "PersistentCookieDecisionNode's rule for an expired cookie, and idleTimeout, are unmeasured; a cookie past its exp is taken as false",
    );
    if (claims.exp * 1000 < this.ctx.now()) return { outcome: "false", callbacks: [] };
    // Measured: for a user the identity store holds, shared username becomes the user's _id; for a name it does not hold, it is the name.
    const matches = await this.query(resource, "userName", claims.sub);
    if (matches.length > 1)
      this.ctx.missing("PersistentCookieDecisionNode lookup matched multiple records");
    const id = matches[0]?._id;
    evidence.measured(
      "PersistentCookieDecisionNode writes shared username as the cookie user's identity _id when the user exists, else the name from the cookie",
      SOURCE,
    );
    setOwn(shared, "username", typeof id === "string" ? id : claims.sub);
    return { outcome: "true", callbacks: [] };
  }

  private stub(type: string, id: string, visits: number): NodeResult {
    const outcome = this.ctx.declared?.(id, visits);
    if (outcome === undefined)
      this.ctx.missing(
        `${type} needs infrastructure the harness cannot model; declare its outcome in JourneyOptions.declaredOutcomes`,
      );
    this.ctx.evidence.assumed(`declared by test: ${type}/${id} -> ${outcome}`);
    return { outcome, callbacks: [], declared: true };
  }

  async run(
    type: string,
    id: string,
    config: NodeDocument,
    shared: Document,
    transient: Document,
    submitted: CallbackEffect[],
    defaultResource: string,
    cookies?: Readonly<Record<string, string>>,
    acceptLanguage = false,
    visits = 0,
  ): Promise<NodeResult> {
    if (PURE_STUBS.includes(type) || (Object.hasOwn(DEVICE_OUTCOMES, type) && this.ctx.declared?.(id, visits) !== undefined))
      return this.stub(type, id, visits);
    switch (type) {
      case "DeviceProfileCollectorNode":
        return this.devices.collect(config, shared, submitted, acceptLanguage);
      case "DeviceMatchNode":
        return this.devices.match(config, shared, transient, defaultResource);
      case "DeviceSaveNode":
        return this.devices.save(config, shared, transient, defaultResource);
      case "AnonymousUserNode":
        return this.anonymous(config, shared);
      case "SetFailureUrlNode":
        return this.failureUrl(config, shared);
      case "SetSuccessUrlNode":
        return this.successUrl(config, shared);
      case "SetStateNode":
        return this.setState(config, shared);
      case "ModifyAuthLevelNode":
        return this.authLevel(config, shared, false);
      case "AuthLevelDecisionNode":
        return this.authLevel(config, shared, true);
      case "MessageNode":
        return this.message(config, submitted, acceptLanguage);
      case "GetAuthenticatorAppNode":
        return this.getAuthenticatorApp(config, submitted, acceptLanguage);
      case "ChoiceCollectorNode":
        return this.choice(config, submitted);
      case "ValidatedUsernameNode":
        return this.validatedUsername(config, shared, id, submitted, defaultResource, visits);
      case "OneTimePasswordCollectorDecisionNode":
        return this.otpCollector(config, shared, submitted);
      case "PersistentCookieDecisionNode":
        return this.persistentCookieDecision(config, shared, defaultResource, cookies);
      case "DataStoreDecisionNode":
        return this.dataStore(shared, transient, defaultResource);
      case "SetSessionPropertiesNode":
        return this.sessionProperties(config);
      case "SetPersistentCookieNode":
        return this.persistentCookie(config, shared);
      case "SetCustomCookieNode":
        return { outcome: "outcome", callbacks: [], cookie: savedCookie(config, this.ctx) };
      case "OneTimePasswordGeneratorNode":
        return this.otp(config, shared);
      case "RetryLimitDecisionNode":
        return this.retryLimit(config, shared, id);
      case "AcceptTermsAndConditionsNode":
        return this.terms(shared, submitted);
      case "product-CaptchaNode":
        return this.captcha(config, id, submitted, visits);
      default:
        return this.ctx.missing(`node type: ${type}`);
    }
  }
}

/**
 * A node type built in the console's node designer, as `GET /am/json/node-designer/node-type` stores it
 * (docs/api/25-journey-runtime.md, "Custom node types"). A tree node of it has `nodeType` "designer-<serviceName>".
 */
export type CustomNodeType = {
  readonly outcomes: readonly string[];
  readonly script: string;
  readonly errorOutcome?: boolean;
  readonly inputs?: readonly string[];
  readonly outputs?: readonly string[];
  readonly displayName?: string;
  readonly properties?: Readonly<
    Record<
      string,
      { readonly type?: string; readonly required?: boolean; readonly multivalued?: boolean }
    >
  >;
  readonly [key: string]: unknown;
};
export const SCRIPT_ERROR_OUTCOME = "Script Error";
/** `listOutcomes` for a custom type: its outcomes, plus "Script Error" when it has an error outcome. */
export function customOutcomes(def: CustomNodeType): readonly string[] {
  return def.errorOutcome === true ? [...def.outcomes, SCRIPT_ERROR_OUTCOME] : def.outcomes;
}
/**
 * The `properties` a custom node's script sees, from the instance. Absent properties follow the measured
 * shape: a multivalued one is an empty array, any other is undefined. A missing required property is
 * `{ abort: true }`, the caller's 401. The script itself runs unmodified in its own scope
 * (java/CustomNodeScope.java), and its `outcome` is routed in the runner (CustomNodeScope.route).
 */
export function customNodeProperties(
  def: CustomNodeType,
  node: NodeDocument,
  missing: (name: string) => never,
): { properties: Record<string, JsonValue> } | { abort: true } {
  const inputs = def.inputs ?? [];
  if (inputs.some((name) => name !== "*"))
    missing(
      "custom node type with named inputs (reads of other state keys are restricted on the tenant)",
    );
  const declared = def.properties ?? {};
  const properties: Record<string, JsonValue> = {};
  for (const [name, spec] of Object.entries(declared)) {
    const value = node[name];
    if (value === undefined) {
      if (spec.required === true) return { abort: true };
      if (spec.multivalued === true) properties[name] = [];
      continue;
    }
    // A bare placeholder in a BOOLEAN or NUMBER property is refused at write time (measured), so a
    // value of another type than the property's was never stored: refuse rather than coerce.
    const wanted = { BOOLEAN: "boolean", NUMBER: "number", STRING: "string" }[String(spec.type)];
    const given = spec.multivalued === true ? undefined : typeof value;
    if (wanted !== undefined && given !== undefined && given !== wanted)
      missing(`custom node property ${name} typed ${String(spec.type)} holding a ${given}`);
    properties[name] = value as JsonValue;
  }
  return { properties };
}
