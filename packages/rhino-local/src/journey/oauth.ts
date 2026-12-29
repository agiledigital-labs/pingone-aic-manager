/**
 * AM's OAuth2 endpoints for a journey's session: `authorize`, `access_token` and `userinfo` of the
 * authorization code and refresh token grants, with the realm's or the client's next-gen claims,
 * access-token and may-act scripts.
 *
 * Measured from 2026-12-27 with throwaway clients (docs/api/05-oauth2-oidc.md, "Authorization code from a
 * journey session" and "Refresh tokens"). Another grant, response type or endpoint is a fault, and so is a
 * setting whose effect was not seen.
 */
import { createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID, sign, type KeyObject } from "node:crypto";
import { isDocument } from "../idm/document.ts";
import type { IdmEmulator } from "../idm/emulator.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { Document } from "../idm/types.ts";
import type { JsonValue } from "../protocol.ts";
import type { JourneyConfig } from "./config.ts";
import { advice, transactionIn, Transactions, type Transaction } from "./transactions.ts";
import type { AuthenticateResult, OAuthRequest } from "./types.ts";

export const OAUTH_SOURCE = "docs/api/05-oauth2-oidc.md (Authorization code from a journey session, 2026-12-27)";
export const PINNED_SOURCE = "docs/api/05-oauth2-oidc.md (What a pinned client's transaction accepts, 2026-12-29)";
const REFUSALS_SOURCE = "docs/api/05-oauth2-oidc.md (Refusals at authorize, 2026-12-29)";
const ACR_SOURCE = "docs/api/05-oauth2-oidc.md (Default ACR values, 2026-12-29)";
const OVERRIDE_SOURCE = "docs/api/05-oauth2-oidc.md (Claims a script may override, 2026-12-29)";
const MAY_ACT_SOURCE = "docs/api/05-oauth2-oidc.md (May-act scripts on a code exchange, 2026-12-29)";
const REFRESH_SOURCE = "docs/api/05-oauth2-oidc.md (Refresh tokens, 2026-12-29)";
const PERSISTENT_SOURCE = "docs/api/05-oauth2-oidc.md (Persistent claims, 2026-12-29)";
/** Any `/oauth2/` path is this file's to answer or refuse. */
export const OAUTH_PATH = /(?:^|\/)oauth2\//;
const ROUTE = /^(?:\/am)?\/?oauth2\/(?:realms\/root\/realms\/)?([^/]+)\/(authorize|access_token|userinfo)$/;

/** A session AM holds, as a cookie names it. */
export type LiveSession = {
  readonly properties: Record<string, string>;
  /** Epoch seconds of the login. */
  readonly authTime: number;
  readonly sid: string;
  readonly ops: string;
  /** From `JourneyOptions.sessions` rather than a journey this emulator ran. */
  readonly fixture: boolean;
  /** The journey that made it, or undefined for a fixture. */
  readonly tree?: string;
  /** Minutes, where a journey set them. */
  readonly maxSessionTime?: number;
  readonly maxIdleTime?: number;
  /** Epoch milliseconds of its last use. */
  used: number;
};
/** The realm defaults, in minutes (docs/api/25, "Set Session Properties"). */
const MAX_SESSION_TIME = 120, MAX_IDLE_TIME = 45;
export function liveSession(properties: Record<string, string>, nowMs: number, fixture: boolean, limits: { maxSessionTime?: number; maxIdleTime?: number } = {}, tree?: string): LiveSession {
  return { properties, authTime: Math.floor(nowMs / 1000), fixture, ...(tree === undefined ? {} : { tree }), sid: trackingId(), ops: randomBytes(32).toString("base64"), used: nowMs,
    ...(limits.maxSessionTime === undefined ? {} : { maxSessionTime: limits.maxSessionTime }), ...(limits.maxIdleTime === undefined ? {} : { maxIdleTime: limits.maxIdleTime }) };
}
/** Whether a session a journey made has run out. A fixture's times are not known, so it stays. */
export function sessionEnded(session: LiveSession, nowMs: number, evidence: Evidence): boolean {
  if (session.fixture) return false;
  const total = nowMs - session.authTime * 1000 >= (session.maxSessionTime ?? MAX_SESSION_TIME) * 60_000;
  const idle = nowMs - session.used >= (session.maxIdleTime ?? MAX_IDLE_TIME) * 60_000;
  if (total || idle)
    evidence.assumed("a session past its maxSessionTime (120 minutes unless the journey set it), or not used for its maxIdleTime (45), is one that was logged out; authorize and access_token count as use");
  return total || idle;
}

export type OAuthContext = "OIDC_CLAIMS" | "OAUTH2_ACCESS_TOKEN_MODIFICATION" | "OAUTH2_MAY_ACT";
/** What a context's script is run with. `given` is the seed its bindings are built from. */
export type OAuthScript = { context: OAuthContext; given: Document; user: string; session: LiveSession | undefined;
  /** For {@link OAuthContext} `OIDC_CLAIMS`: the id token's claims are wanted, rather than userinfo's. */
  idToken?: boolean };
/** What {@link OAuth} asks of the engine it belongs to. */
export type OAuthHost = {
  readonly config: JourneyConfig;
  readonly idm: IdmEmulator;
  readonly evidence: Evidence;
  readonly secrets: Readonly<Record<string, string>>;
  missing(name: string): never;
  /** Epoch milliseconds. */
  now(): number;
  origin(request: OAuthRequest): URL;
  /** A configuration value with its ESV placeholders resolved. */
  resolve(value: unknown): unknown;
  /** The session the request's cookie names, or `token` does; `undefined` for none, or one that ended. */
  session(request: OAuthRequest, token?: string): { token: string; live: LiveSession } | undefined;
  /** The session as it is now, or undefined once it has ended. */
  live(token: string): LiveSession | undefined;
  /** The result the context's reader makes, or undefined when the script threw. */
  run(id: string, script: OAuthScript): Promise<Document | undefined>;
};
type Reply = Omit<AuthenticateResult, "provenance">;
type Code = {
  readonly client: string;
  readonly session: string;
  readonly user: string;
  readonly scopes: readonly string[];
  readonly redirectUri: string | undefined;
  readonly nonce: string | undefined;
  readonly state: string | undefined;
  readonly challenge: { readonly value: string; readonly method: string } | undefined;
  readonly expires: number;
  /** The `authGrantId` of the tokens it was exchanged for, or that an exchange of it failed. */
  spent?: { grant: string } | "failed";
};
/** An access token. */
type Grant = { readonly id: string; readonly client: string; readonly session: string; readonly user: string; readonly scopes: readonly string[]; readonly expires: number; revoked?: boolean };
/** What a code or a refresh token gives its tokens. */
type Origin = {
  readonly user: string;
  /** The scopes of these tokens, which a refresh may have asked fewer of. */
  readonly scopes: readonly string[];
  readonly authGrantId: string;
  /** Epoch seconds of the login. */
  readonly authTime: number;
  readonly authLevel: number;
  readonly sid: string;
  readonly ops: string;
  /** The session's token, whether or not it has ended. */
  readonly session: string;
};
/** Only a code has a session: a refresh has none, though it may still be alive. */
type Source = Origin & (
  | { readonly grantType: "authorization_code"; readonly code: { readonly text: string; readonly nonce: string | undefined; readonly state: string | undefined; readonly live: LiveSession }; readonly held?: undefined }
  | { readonly grantType: "refresh_token"; readonly held: Refresh; readonly code?: undefined });
type Refresh = Origin & {
  readonly client: string;
  readonly acr: string | undefined;
  readonly act: JsonValue;
  readonly mayAct: JsonValue;
  /** The realm's persistentClaims that the access token had. */
  readonly claims: Document;
  readonly expires: number;
  /** Used for a new one, or revoked with its grant. */
  spent?: "used" | "revoked";
};
type Client = { readonly id: string; readonly doc: Document };

const base64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");
const trackingId = (): string => `${randomUUID()}-${randomInt(1_000_000, 10_000_000)}`;
const opaque = (): string => randomBytes(20).toString("base64url");
/** OpenID Connect's half hash, as `at_hash`, `c_hash` and `s_hash` carry it. */
const halfHash = (value: string): string => createHash("sha256").update(value).digest().subarray(0, 16).toString("base64url");
const words = (value: string | undefined): string[] => [...new Set((value ?? "").split(" ").filter((word) => word !== ""))];
/** The words of a `response_type`, as a set. A space before or between them leaves an empty one, which is no response type; those after them do not. */
const responseTypes = (value: string | undefined): string[] => value ? [...new Set(value.replace(/ +$/, "").split(" "))] : [];
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((one) => b.includes(one));
/** The keys as a Java HashMap of up to 12 of them lists them, which is how AM lists a request's parameters. */
const hashOrder = (keys: readonly string[]): string[] => {
  const bucket = (key: string): number => {
    let hash = 0;
    for (let at = 0; at < key.length; at += 1) hash = (Math.imul(31, hash) + key.charCodeAt(at)) | 0;
    return (hash ^ (hash >>> 16)) & 15;
  };
  return [...keys].sort((left, right) => bucket(left) - bucket(right));
};
const own = (doc: Document | undefined, key: string): JsonValue | undefined => (doc && Object.hasOwn(doc, key) ? doc[key] : undefined);

/** One RSA key per process: making one is slow, and nothing tells two emulators' keys apart. */
let signing: { key: KeyObject; kid: string } | undefined;
function jwt(claims: Document): string {
  signing ??= { key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey, kid: randomBytes(20).toString("base64") };
  const text = `${base64url(JSON.stringify({ typ: "JWT", kid: signing.kid, alg: "RS256" }))}.${base64url(JSON.stringify(claims))}`;
  return `${text}.${sign("RSA-SHA256", Buffer.from(text), signing.key).toString("base64url")}`;
}
/** The claims of a JWT, unverified. */
export function decodeJwt(token: string): Document {
  return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Document;
}

/** Realm settings a hand-written `oauthProvider` may leave out: what the measured tenant had. */
const PROVIDER_DEFAULTS: Readonly<Record<string, JsonValue>> = {
  "coreOAuth2Config.accessTokenLifetime": 3600,
  "coreOAuth2Config.codeLifetime": 120,
  "coreOAuth2Config.statelessTokensEnabled": true,
  "coreOAuth2Config.issueRefreshToken": true,
  "coreOAuth2Config.issueRefreshTokenOnRefreshedToken": true,
  "coreOAuth2Config.refreshTokenLifetime": 604_800,
  "coreOAuth2Config.refreshTokenGracePeriod": 0,
  "coreOIDCConfig.jwtTokenLifetime": 3600,
  "consent.clientsCanSkipConsent": true,
  "advancedOAuth2Config.codeVerifierEnforced": "false",
  "advancedOAuth2Config.tokenSigningAlgorithm": "RS256",
  "advancedOAuth2Config.tokenEncryptionEnabled": false,
  "advancedOAuth2Config.persistentClaims": [],
  "advancedOIDCConfig.alwaysAddClaimsToToken": true,
};
/**
 * Settings that change what an exchange does in a way nothing here models, with the values that leave
 * it as measured. One left out is AM's default, which is among them.
 */
const NONE = ["", "[Empty]"], NOT = [false], JAVA = ["PROVIDER", "JAVA"], NO_ITEMS = [[], {}];
const CLIENT_SETTINGS: readonly (readonly [string, readonly JsonValue[]])[] = [
  ["coreOAuth2ClientConfig.loopbackInterfaceRedirection", NOT],
  ["advancedOAuth2ClientConfig.subjectType", ["Public", "public"]],
  ["advancedOAuth2ClientConfig.mixUpMitigation", NOT],
  ["advancedOAuth2ClientConfig.require_pushed_authorization_requests", NOT],
  ["coreOpenIDClientConfig.defaultMaxAgeEnabled", NOT],
  ["signEncOAuth2ClientConfig.mTLSCertificateBoundAccessTokens", NOT],
];
/** The realm's, with the name a client overrides it by. */
const PROVIDER_SETTINGS: readonly (readonly [string, string | undefined, readonly JsonValue[]])[] = [
  ["pluginsConfig.validateScopePluginType", "validateScopePluginType", JAVA],
  ["pluginsConfig.authorizeEndpointDataProviderPluginType", "authorizeEndpointDataProviderPluginType", JAVA],
  ["coreOAuth2Config.usePolicyEngineForScope", "usePolicyEngineForScope", NOT],
  ["coreOAuth2Config.macaroonTokensEnabled", undefined, NOT],
  ["consent.enableRemoteConsent", "enableRemoteConsent", NOT],
  ["advancedOAuth2Config.requirePushedAuthorizationRequests", undefined, NOT],
  ["advancedOAuth2Config.includeSubnameInTokenClaims", undefined, [true]],
  ["advancedOAuth2Config.includeClientIdClaimInStatelessTokens", undefined, [true]],
  ["advancedOIDCConfig.amrMappings", undefined, NO_ITEMS],
  ["advancedOIDCConfig.defaultACR", undefined, NO_ITEMS],
  ["advancedOIDCConfig.storeOpsTokens", undefined, [true]],
];
const AUTHORIZE_PARAMETERS = ["client_id", "response_type", "redirect_uri", "scope", "state", "nonce", "code_challenge", "code_challenge_method", "decision", "csrf", "acr_values", "TxId", "oauthObjectKey"];
const TOKEN_PARAMETERS = ["grant_type", "code", "redirect_uri", "client_id", "client_secret", "code_verifier"];
const GRANTS = ["authorization_code", "client_credentials", "password", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code",
  "urn:ietf:params:oauth:grant-type:jwt-bearer", "urn:ietf:params:oauth:grant-type:token-exchange", "urn:ietf:params:oauth:grant-type:saml2-bearer",
  "urn:ietf:params:oauth:grant-type:uma-ticket", "urn:openid:params:grant-type:ciba"];
/** Scopes whose claims come from the realm's own claims script. */
const PROFILE_SCOPES = ["profile", "email", "address", "phone"];
const CHALLENGE_METHODS = ["plain", "S256"];
/** The response types AM knows; any other word is unsupported whatever the client has. */
const RESPONSE_TYPES = ["code", "token", "id_token", "device_code"];
const BAD_GRANT = ["invalid_grant", "The provided access grant is invalid, expired, or revoked."] as const;
/** What a claims script makes of an id token (context-oidc-claims.cjs, `__rhinoLocalOidcIdToken`). */
type IdTokenClaims = { claims: Document; without: string[]; refusal: { error: string; description: string } | null; orderAssumed: boolean };
/** The refresh token grant words it differently. */
const BAD_REFRESH = ["invalid_grant", "grant is invalid"] as const;
/** The lifetime that a client's refreshTokenLifetime of -1 gives. */
const UNLIMITED = 251_603_667_001;
/** Names of AM's own claims that change nothing in persistentClaims, as tried; and those that were not. */
const STANDARD_CLAIMS = ["scope", "aud", "nonce", "auth_level", "grant_type", "permissions", "claims"];
const OTHER_CLAIMS = ["sub", "subname", "cts", "auditTrackingId", "iss", "tokenName", "token_type", "authGrantId", "client_id", "nbf", "auth_time", "realm", "exp", "iat", "expires_in", "jti", "act",
  "may_act", "cnf"];
/** What AM puts in the body of a token response. */
const BODY_FIELDS = ["access_token", "refresh_token", "scope", "id_token", "token_type", "expires_in", "nonce"];
/** Claims that AM writes in a refresh token and not in an access token, so a script can set them there. */
const REFRESH_CLAIMS = ["acr", "sid", "ops"];
const BAD_CLIENT = ["invalid_client", "Client authentication failed"] as const;
const BAD_REDIRECT = ["redirect_uri_mismatch", "The redirection URI provided does not match a pre-registered value."] as const;

export class OAuth {
  private readonly host: OAuthHost;
  private codes = new Map<string, Code>();
  private grants = new Map<string, Grant>();
  private refreshes = new Map<string, Refresh>();
  private readonly transactions = new Transactions();
  constructor(host: OAuthHost) { this.host = host; }
  inherit(parent: OAuth): void {
    this.codes = structuredClone(parent.codes);
    this.grants = structuredClone(parent.grants);
    this.refreshes = structuredClone(parent.refreshes);
    this.transactions.inherit(parent.transactions);
  }

  /** The transaction an `authIndexType=composite_advice` names. */
  advised(text: string): Transaction & { id: string } {
    const id = transactionIn(text), transaction = this.transactions.get(id);
    if (id === undefined || !transaction) this.host.missing("authIndexType composite_advice whose advice is not one that authorize gave for a client with a treeName");
    return { ...transaction, id };
  }
  /** The journey of a transaction succeeded with `session`; false when another run of it did so first. */
  approve(id: string, session: string): boolean {
    this.host.evidence.measured("the session a transaction's journey gives finishes the authorize request it was made for, once", PINNED_SOURCE);
    return this.transactions.approve(id, session);
  }

  /**
   * `session` stands for the session cookie, for a caller that exchanges a session and was sent to no
   * journey: the pinned journey's own is then taken as the one its transaction approved.
   */
  async request(request: OAuthRequest, session?: string): Promise<Reply> {
    const [, realm, endpoint] = ROUTE.exec(request.path) ?? [];
    if (realm !== this.host.config.realm || !["GET", "POST"].includes(request.method)) this.host.missing(`OAuth2 route: ${request.method} ${request.path}`);
    if (endpoint === "authorize") return this.authorize(request, session);
    if (endpoint === "userinfo") return this.userinfo(request);
    if (request.method !== "POST") this.host.missing(`OAuth2 access_token by ${request.method}`);
    return this.exchange(request);
  }

  // --- authorize ---

  private authorize(request: OAuthRequest, sessionToken?: string): Reply {
    const host: OAuthHost = this.host;
    const given = this.parameters(request, AUTHORIZE_PARAMETERS, "authorize");
    const clientId = given.client_id;
    if (clientId === undefined && request.method === "GET" && given.TxId !== undefined) {
      host.evidence.measured("a GET of a goto without the request's parameters, as one that began with a POST has, is a 400 page", PINNED_SOURCE);
      return this.page(request, "invalid_request", "Missing parameter, 'client_id'");
    }
    if (clientId === undefined) host.missing("authorize without a client_id");
    const client = this.client(clientId);
    this.measured("an unknown client, or a redirect_uri the client does not register, is a 400 error page; other refusals go to the redirect_uri as error, error_description, iss and state");
    this.refusals("an unknown client comes first, then the redirect_uri, then the response_type, and only then csrf, decision and scope");
    if (!client) return this.page(request, ...BAD_CLIENT);
    this.checkSettings(client);
    const registered = this.texts(client, "coreOAuth2ClientConfig", "redirectionUris");
    const target = given.redirect_uri ?? (registered.length === 1 ? registered[0]! : host.missing("authorize without a redirect_uri for a client that does not register exactly one"));
    if (!registered.includes(target) || target.includes("#")) return this.page(request, ...BAD_REDIRECT);
    const types = responseTypes(given.response_type), implicit = types.includes("token") || types.includes("id_token");
    const refuse = (error: string, description: string): Reply => {
      const pairs = Object.entries({ error_description: description, iss: this.issuer(request), state: given.state, error }).filter(([, value]) => value !== undefined);
      // Not a form's encoding, which the redirect that carries a code has.
      const text = pairs.map(([key, value]) => `${key}=${encodeURIComponent(value!).replace(/%(?:2[4CF]|3[ABF]|40)/g, decodeURIComponent)}`).join("&");
      const at = target.replace(/\?$/, "");
      return this.redirect(`${at}${implicit ? "#" : at.includes("?") ? "&" : "?"}${text}`);
    };
    if (!types.length) {
      this.refusals("a GET without a response_type is refused at the redirect_uri, and a POST by a 500 server_error page, whatever its csrf");
      return request.method === "GET" ? refuse("invalid_request", "Missing parameter, 'response_type'") : this.page(request, "server_error", "Missing parameter, 'response_type'", 500);
    }
    const session = host.session(request, sessionToken);
    const allowed = this.texts(client, "coreOAuth2ClientConfig", "scopes").map((scope) => scope.split("|")[0]!);
    const asked = words(given.scope);
    const scopes = asked.length ? asked : this.texts(client, "coreOAuth2ClientConfig", "defaultScopes").map((scope) => scope.split("|")[0]!);
    const badType = !this.texts(client, "advancedOAuth2ClientConfig", "responseTypes").some((one) => sameSet(words(one), types));
    const badScope = !scopes.length || scopes.some((scope) => !allowed.includes(scope));
    const badCsrf = request.method === "POST" && given.csrf !== session?.token, denied = request.method === "POST" && given.decision !== "allow";
    const pinned = this.pinned(client);
    if (pinned === undefined && request.method === "POST" && Object.keys(request.query ?? {}).length) host.missing("OAuth2 authorize by POST with query parameters for a client without a treeName");
    const unordered = [badType, !session || badCsrf, badScope, denied];
    // With a session the order of csrf, decision and scope is measured. Of the three, a request without
    // one was sent with a bad scope alone.
    if (pinned === undefined || badType) this.oneOf(unordered, session !== undefined || !badType && !denied && given.csrf !== undefined);
    if (badType) {
      this.refusals("a response type the client lacks, or AM does not know, is refused before csrf, decision and scope, in the redirect_uri's fragment when token or id_token is in it");
      return refuse("unsupported_response_type", types.every((one) => RESPONSE_TYPES.includes(one)) ? "Client does not support this response type." : "Response type is not supported.");
    }
    if (!sameSet(types, ["code"])) host.missing(`authorize response_type: ${given.response_type}`);
    const scopeRefusal = !scopes.length ? "No scope requested and no default scope configured" : badScope ? "Unknown/invalid scope(s)" : undefined;
    let transaction: { used?: boolean } | undefined;
    if (pinned !== undefined) {
      host.evidence.measured("a client with a treeName has its scope checked, then its transaction; once its journey is done its csrf comes first, then its decision, then its scope", PINNED_SOURCE);
      transaction = this.finished(given, client.id, pinned, session, sessionToken !== undefined);
      if (!transaction) {
        if (badScope && (badCsrf || denied || given.TxId !== undefined)) host.evidence.assumed("a pinned client's bad scope is refused before its journey is done whatever its csrf, decision and TxId");
        return scopeRefusal !== undefined ? refuse("invalid_scope", scopeRefusal) : this.unfinished(request, given, client.id, pinned);
      }
      host.evidence.assumed("a transaction can be finished however long ago it began");
      if (given.acr_values !== undefined) host.evidence.assumed("acr_values does not change the acr that a pinned client's id token has");
      // AM leaves the transaction to finish another time when it refuses.
      if (!badCsrf && !denied && badScope) host.evidence.assumed("a bad scope leaves a finished journey's transaction unused, as a refused csrf and decision do");
    } else {
      if ((given.TxId ?? given.oauthObjectKey) !== undefined) host.missing("authorize with a TxId or oauthObjectKey for a client without a treeName");
      const login = this.acrLogin(request, given, client);
      if (login) {
        this.oneOf([true, badScope, badCsrf, denied]);
        return login;
      }
    }
    if (!session) {
      if (request.method === "GET") host.evidence.assumed("the goto of a GET authorize without a session keeps its query");
      this.measured("authorize without a live session goes to the login page, with itself as goto");
      return this.login(request);
    }
    session.live.used = host.now();
    if (request.method === "POST") this.measured("a POST to authorize needs decision=allow and the session's token as csrf, consent implied or not; a missing or wrong csrf is a 400 error page");
    if (badCsrf) return this.page(request, "bad_request");
    if (denied) return refuse("access_denied", "Resource Owner did not authorize the request");
    if (scopeRefusal !== undefined) return refuse("invalid_scope", scopeRefusal);
    if (!asked.length) host.evidence.assumed("authorize without a scope grants the client's defaultScopes");
    if (request.method === "GET") {
      if (this.value(client, "advancedOAuth2ClientConfig", "isConsentImplied") !== true || this.provider("consent.clientsCanSkipConsent", client, "clientsCanSkipConsent") !== true)
        host.missing("the consent page: a GET needs the client's isConsentImplied and clientsCanSkipConsent (its own where its overrides are on, else the realm's); POST authorize with decision=allow and csrf=<the session> instead");
      if ((given.decision ?? given.csrf) !== undefined) this.measured("a GET of authorize ignores decision and csrf, a denial too");
    }
    const method = given.code_challenge_method ?? "plain";
    if (!CHALLENGE_METHODS.includes(method) || given.code_challenge === undefined && given.code_challenge_method !== undefined)
      this.refusals("authorize takes any code_challenge_method, one without a code_challenge too; the exchange refuses an unknown one");
    if (given.code_challenge === undefined && this.provider("advancedOAuth2Config.codeVerifierEnforced") !== "false")
      host.missing("authorize without a code_challenge where the realm's codeVerifierEnforced is not \"false\"");
    const code = opaque();
    const granted: Code = {
      client: client.id, session: session.token, user: this.user(session.live), scopes: this.ordered(scopes), redirectUri: given.redirect_uri, nonce: given.nonce, state: given.state,
      challenge: given.code_challenge === undefined ? undefined : { value: given.code_challenge, method },
      expires: host.now() + this.seconds(client, "authorizationCodeLifetime", "coreOAuth2Config.codeLifetime") * 1000,
    };
    // After the last fault, which leaves the journey's approval to a request that can be answered.
    this.codes.set(code, granted);
    if (transaction) transaction.used = true;
    this.measured("authorize answers 302 to the redirect_uri with code, iss, state and client_id, by GET or POST, as often as a session asks");
    // Joined as text: AM leaves the redirect_uri as it was registered, and URL would escape and complete it.
    const query = new URLSearchParams({ code, iss: this.issuer(request), ...(given.state === undefined ? {} : { state: given.state }), client_id: client.id });
    return this.redirect(`${target}${target.includes("?") ? "&" : "?"}${query.toString()}`);
  }

  /** The login page, with the authorize request as its goto: what a form holds is not in it. */
  private login(request: OAuthRequest, index: Readonly<Record<string, string>> = {}, kept: Readonly<Record<string, string>> = {}): Reply {
    const at = this.absolute(request, this.rooted(request));
    const given = Object.entries(request.query ?? {}).flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : value.map((one) => [key, one]));
    const query = new URLSearchParams({ ...Object.fromEntries(given) as Record<string, string>, ...kept }).toString();
    const login = new URL(this.absolute(request, "/am/UI/Login"));
    login.search = new URLSearchParams({ realm: `/${this.host.config.realm}`, ...index, goto: query ? `${at}?${query}` : at }).toString();
    return this.redirect(this.withPort(login));
  }

  /** The journey a client pins, or undefined when it pins none. */
  private pinned(client: Client): string | undefined {
    const tree = this.value(client, "advancedOAuth2ClientConfig", "treeName");
    if (tree === undefined || NONE.includes(tree as string)) return undefined;
    if (typeof tree !== "string" || !this.host.config.tree(tree)) this.host.missing(`OAuth2 client ${client.id}: its treeName ${JSON.stringify(tree)} is not a journey of the configuration`);
    return tree;
  }

  /** The transaction that `session` finishes, or undefined when the pinned client's request has no such one. */
  private finished(given: Readonly<Record<string, string>>, client: string, tree: string,
    session: { token: string; live: LiveSession } | undefined, exchanging: boolean): { used?: boolean } | undefined {
    const { evidence } = this.host;
    if (exchanging && session && (session.live.fixture || session.live.tree === tree)) {
      evidence.assumed("exchangeSession for a client with a treeName: a session its journey made, or a sessions fixture, is the one the journey gave when authorize sent the user to it");
      return {};
    }
    const transaction = this.transactions.get(given.TxId);
    if (transaction && (transaction.client !== client || transaction.tree !== tree)) this.host.missing("authorize with a TxId of another client or journey");
    return session && transaction?.session === session.token && !transaction.used ? transaction : undefined;
  }
  /** Where a pinned client's authorize is sent before its journey is done for it. */
  private unfinished(request: OAuthRequest, given: Readonly<Record<string, string>>, client: string, tree: string): Reply {
    const { evidence } = this.host;
    const transaction = this.transactions.get(given.TxId);
    if (transaction?.session !== undefined && !transaction.used) {
      evidence.measured("authorize with a TxId whose journey is done, by another session or none, goes to the login page for the journey by name", PINNED_SOURCE);
      return this.login(request, { authIndexType: "service", authIndexValue: tree });
    }
    evidence.measured("authorize for a client with a treeName goes to the login page with a new TransactionConditionAdvice, whatever session it has, and so does a TxId that is unknown, used or whose journey is not done; its goto has the request's query, and nothing of a form", PINNED_SOURCE);
    const id = this.transactions.begin(client, tree), oauthObjectKey = randomUUID();
    return this.login(request, { authIndexType: "composite_advice", authIndexValue: advice(id), oauthObjectKey }, { TxId: id, oauthObjectKey });
  }

  /** The login page that an acr of the client's asks for: only a key of the realm's `loaMapping` does. */
  private acrLogin(request: OAuthRequest, given: Readonly<Record<string, string>>, client: Client): Reply | undefined {
    const host: OAuthHost = this.host, { evidence } = host;
    const wanted = given.acr_values === undefined ? this.texts(client, "coreOpenIDClientConfig", "defaultAcrValues") : words(given.acr_values);
    if (!wanted.length) return undefined;
    const mapping = this.realm("advancedOIDCConfig.loaMapping");
    if (!isDocument(mapping)) host.missing("defaultAcrValues or acr_values without the realm's advancedOIDCConfig.loaMapping, which says whether one of them asks for a journey: put it in `oauthProvider` of JourneyConfig");
    const keys = wanted.filter((value) => Object.hasOwn(mapping, value));
    if (!keys.length) {
      evidence.measured("defaultAcrValues and acr_values that the realm's loaMapping does not have change nothing, and the id token's acr is not one of them", ACR_SOURCE);
      return undefined;
    }
    if (given.acr_values !== undefined) host.missing(`acr_values that the realm's loaMapping has: ${keys[0]}`);
    const journeys = keys.filter((key) => mapping[key] !== "[Empty]");
    if (journeys.length) host.missing(`defaultAcrValues that the realm's loaMapping gives a journey: ${journeys[0]}`);
    evidence.measured("a defaultAcrValues that the realm's loaMapping has with the journey [Empty] sends authorize to the login page for the journey \"[Empty]\", with a session or without", ACR_SOURCE);
    return this.login(request, { authIndexType: "service", authIndexValue: "[Empty]" });
  }

  /** Labels the refusal of a request with more than one thing wrong, unless AM was asked with those two. */
  private oneOf(wrong: readonly boolean[], tried = false): void {
    if (!tried && wrong.filter(Boolean).length > 1) this.host.evidence.assumed("which of two things wrong with one authorize or access_token request is reported");
  }

  // --- access_token ---

  private async exchange(request: OAuthRequest): Promise<Reply> {
    const host: OAuthHost = this.host;
    const form = new URLSearchParams(request.form ? Object.entries(request.form) : request.rawBody ?? "");
    if (request.method === "POST" && form.get("grant_type") === "refresh_token") return this.refresh(request, this.parameters(request, undefined, "access_token"));
    const given = this.parameters(request, TOKEN_PARAMETERS, "access_token");
    this.measured("each refusal of a code exchange with one thing wrong: status, error and error_description");
    if (given.grant_type === undefined) return this.refusal("invalid_request", "Grant type is not set");
    if (!GRANTS.includes(given.grant_type)) return this.refusal("unsupported_grant_type", "Unknown Grant Type");
    const client = this.authenticated(request, given);
    if ("status" in client) return client;
    if (!this.texts(client, "advancedOAuth2ClientConfig", "grantTypes").includes(given.grant_type))
      return this.refusal("unauthorized_client", "The authenticated client is not authorized to use this authorization grant type.");
    if (given.grant_type !== "authorization_code") host.missing(`OAuth2 grant: ${given.grant_type}`);
    if (given.code === undefined) return this.refusal("invalid_request", "Missing parameter, 'code'");
    const code = this.codes.get(given.code);
    if (!code) return this.refusal(...BAD_GRANT);
    if (code.spent === "failed") host.missing("a second exchange of a code whose first exchange was refused");
    if (code.spent) {
      host.evidence.measured("exchanging a code again is refused and revokes the access and refresh tokens it gave, and those that refreshing gave", REFRESH_SOURCE);
      this.oneOf([true, host.now() >= code.expires]);
      if (code.client !== client.id) host.evidence.assumed("another client's exchange of a used code is refused, and revokes the tokens, as its own client's does");
      this.revoke(code.spent.grant);
      return this.refusal(...BAD_GRANT);
    }
    code.spent = "failed";
    if (code.client !== client.id) {
      host.evidence.assumed("a code of another client is refused as an unknown one is");
      return this.refusal(...BAD_GRANT);
    }
    const sent = code.challenge?.method === "S256" && given.code_verifier !== undefined ? createHash("sha256").update(given.code_verifier).digest("base64url") : given.code_verifier;
    const unknownMethod = code.challenge !== undefined && !CHALLENGE_METHODS.includes(code.challenge.method);
    this.oneOf([host.now() >= code.expires, given.redirect_uri !== code.redirectUri, code.challenge ? unknownMethod || sent !== code.challenge.value : sent !== undefined, !host.live(code.session)]);
    if (host.now() >= code.expires) return this.refusal("invalid_grant", "Authorization code expired.");
    if (given.redirect_uri !== code.redirectUri)
      return given.redirect_uri === undefined || code.redirectUri === undefined ? this.refusal(...BAD_GRANT) : this.refusal(...BAD_REDIRECT);
    if (code.challenge) {
      if (unknownMethod) this.refusals("the exchange refuses an unknown code_challenge_method once there is a code_verifier");
      if (given.code_verifier === undefined) return this.refusal("invalid_grant", "code_verifier parameter required");
      if (unknownMethod) return this.refusal("invalid_request", "Invalid code challenge method specified.");
      if (sent !== code.challenge.value) return this.refusal(...BAD_GRANT);
    } else if (sent !== undefined) {
      this.refusals("a code_verifier for a code that had no code_challenge is refused as a wrong one is");
      return this.refusal(...BAD_GRANT);
    }
    const session = host.live(code.session);
    if (!session) {
      this.measured("a code whose session has ended is a 500 server_error");
      return this.failure("Invalid session ID.Session not found. This likely means it has expired and been removed.");
    }
    session.used = host.now();
    if (!host.idm.readIdentity(this.users(), code.user)) host.missing("a code exchange for a user who is no longer in the IDM records");
    const authLevel = Number(session.properties.AuthLevel ?? 0);
    if (!Number.isInteger(authLevel)) host.missing(`the auth_level of a session whose AuthLevel is ${session.properties.AuthLevel}`);
    const authGrantId = opaque();
    const reply = await this.issue(request, given, client, { grantType: "authorization_code", user: code.user, scopes: code.scopes, authGrantId, authTime: session.authTime, authLevel,
      sid: session.sid, ops: session.ops, session: code.session, code: { text: given.code, nonce: code.nonce, state: code.state, live: session } });
    if (reply.status === 200) code.spent = { grant: authGrantId };
    return reply;
  }

  /** The refresh token grant. AM reads no other parameter, and says nothing of one. */
  private async refresh(request: OAuthRequest, given: Readonly<Record<string, string>>): Promise<Reply> {
    const host: OAuthHost = this.host, { evidence } = host;
    evidence.measured("each refusal of a refresh, in this order: no refresh_token, the client, its grantTypes, the token, the scope", REFRESH_SOURCE);
    const text = given.refresh_token;
    if (text === undefined) return this.refusal("invalid_request", "Missing parameter, 'refresh_token'");
    const client = this.authenticated(request, given);
    if ("status" in client) return client;
    if (!this.texts(client, "advancedOAuth2ClientConfig", "grantTypes").includes("refresh_token"))
      return this.refusal("unauthorized_client", "The client is not authorized to request an authorization code using this method.");
    const grants = this.realm("advancedOAuth2Config.grantTypes");
    if (Array.isArray(grants) && !grants.includes("refresh_token")) host.missing("a refresh in a realm whose grantTypes lack refresh_token");
    const held = this.refreshes.get(text);
    if (!held || held.client !== client.id || held.spent === "revoked" || host.now() >= held.expires) return this.refusal(...BAD_REFRESH);
    if (held.spent) {
      if (this.provider("coreOAuth2Config.refreshTokenGracePeriod") !== 0) host.missing("a refresh token used again where the realm's refreshTokenGracePeriod is not 0");
      evidence.measured("a refresh token works once, and using it again revokes nothing", REFRESH_SOURCE);
      return this.refusal(...BAD_REFRESH);
    }
    const asked = words(given.scope), badScope = asked.some((scope) => !held.scopes.includes(scope));
    const user = host.idm.readIdentity(this.users(), held.user), status = user?.accountStatus ?? "active";
    if (status !== "active" && status !== "inactive") evidence.assumed("a user whose accountStatus is neither active nor inactive cannot refresh");
    if (!user || status !== "active") {
      evidence.measured("a refresh for a user who is inactive or gone is refused", REFRESH_SOURCE);
      this.oneOf([true, badScope]);
      return this.refusal(...BAD_REFRESH);
    }
    if (badScope) return this.refusal("invalid_scope", "Unknown/invalid scope(s)");
    evidence.measured("a refresh may ask for fewer of the scopes the token was given, whatever the client's are now; the next refresh token keeps them all", REFRESH_SOURCE);
    // Lets refreshes sent at once all pass the checks above, script or no script: AM gave five a 200 each.
    await undefined;
    const reply = await this.issue(request, given, client, { ...held, grantType: "refresh_token", scopes: asked.length ? this.ordered(asked) : held.scopes, held });
    if (reply.status !== 200) evidence.assumed("a refresh that any script fails leaves its refresh token to use again, as the access token script does");
    if (this.refreshes.get(text)?.spent === "revoked") {
      evidence.assumed("a refresh under way when its grant is revoked gives tokens that are revoked too");
      this.revoke(held.authGrantId);
    }
    return reply;
  }

  /** Ends every token of one authorization. */
  private revoke(grant: string): void {
    for (const [token, access] of this.grants) if (access.id === grant) {
      access.revoked = true;
      this.host.idm.refuseToken(token, "revoked");
    }
    for (const refresh of this.refreshes.values()) if (refresh.authGrantId === grant) refresh.spent = "revoked";
  }
  /** Scopes in the order AM lists them. */
  private ordered(scopes: readonly string[]): string[] {
    if (scopes.length > 12) this.host.evidence.assumed("the order AM lists more than 12 scopes in");
    this.host.evidence.measured("AM lists the scopes of a request in the order of a Java HashSet, not the request's", REFRESH_SOURCE);
    return hashOrder(scopes);
  }

  private async issue(request: OAuthRequest, given: Readonly<Record<string, string>>, client: Client, from: Source): Promise<Reply> {
    const host: OAuthHost = this.host, realm = `/${host.config.realm}`;
    const nowMs = host.now(), iat = Math.floor(nowMs / 1000);
    const { grantType, user, authTime, code, held } = from, session = code?.live, nonceGiven = code?.nonce ?? null;
    if (this.provider("coreOAuth2Config.statelessTokensEnabled", client, "statelessTokensEnabled") !== true) host.missing("statelessTokensEnabled false: AM's opaque access tokens");
    if (this.provider("advancedOAuth2Config.tokenSigningAlgorithm") !== "RS256") host.missing("an access token signing algorithm that is not RS256");
    if (this.provider("advancedOAuth2Config.tokenEncryptionEnabled", client, "tokenEncryptionEnabled") !== false) host.missing("encrypted access tokens");
    const lifetime = this.seconds(client, "accessTokenLifetime", "coreOAuth2Config.accessTokenLifetime");
    const base = {
      realm, scopes: [...from.scopes],
      client: this.clientSeed(client),
      request: { params: Object.fromEntries(hashOrder(Object.keys(given)).filter((key) => key !== "client_secret").map((key) => [key, [given[key]!]])), headers: this.headers(request), uri: this.rooted(request) },
    };
    if (given.code_verifier !== undefined) host.evidence.assumed("where code_verifier is in the order of a script's requestParams");
    const ids = { auditTrackingId: trackingId(), authGrantId: from.authGrantId, jti: opaque() };
    const expiryTime = nowMs + lifetime * 1000;
    const kept = held ? this.persistent(held.claims) : {}, delegation = { act: held?.act ?? null, mayAct: held?.mayAct ?? null };
    let token: Document = { scope: [...from.scopes], expiryTime, nonce: nonceGiven, authLevel: from.authLevel, claims: null, ...delegation, permissions: null, responseFields: {},
      fields: { ...kept, aud: client.id } };
    const scopeClass = held ? "java.util.HashSet" : "java.util.LinkedHashSet";
    const modification = this.plugin(client, "accessTokenModification");
    if (session) this.measured("the access token script runs first, then the claims script, which sees the session properties and attributes the first one set");
    if (modification !== undefined) {
      host.evidence.measured("what the access token script reads of a code exchange's token and of a refreshed one, which has no nonce and no session binding", REFRESH_SOURCE);
      const shown: Document = { subname: user, ...kept, expires_in: lifetime - 1 };
      const result = await host.run(modification, {
        context: "OAUTH2_ACCESS_TOKEN_MODIFICATION", user, session,
        given: { ...base, accessToken: { clientId: client.id, resourceOwnerId: user, grantType, realm, scope: [...from.scopes], authTimeSeconds: authTime,
          fields: Object.fromEntries(hashOrder(Object.keys(shown)).map((name) => [name, shown[name]!])), carried: Object.keys(kept),
          held: { values: { grant_type: grantType, sub: user }, scope: scopeClass },
          expiryTime, nonce: nonceGiven, authLevel: from.authLevel, ...delegation, tokenId: ids.jti, auditTrackingId: ids.auditTrackingId, authGrantId: ids.authGrantId } },
      });
      if (!result) return this.failure("Error running access token modification plugin");
      if (typeof result.refusal === "string") return this.failure(result.refusal);
      token = result.final as Document;
      const taken = Object.keys(token.responseFields as Document).find((name) => BODY_FIELDS.includes(name));
      if (taken !== undefined) host.missing(`a script's response field named ${taken}, which AM's own reply has too`);
    }
    const scope = token.scope as string[];
    if (!scope.length) host.missing("an access token whose script left it no scope");
    if (scope.join(" ") !== from.scopes.join(" ")) {
      if (held) host.evidence.measured("on a refresh a script's setScope changes the access token's scope and what the claims script sees, not the body's scope or whether there is an id token", REFRESH_SOURCE);
      else host.evidence.assumed("a script's setScope decides the token's scope, the body's, what the claims script sees and whether there is an id token");
    }
    // What the client is told it has, and is given an id token by.
    const answered = held ? from.scopes : scope;
    const { expires_in: _shown, subname: _subname, ...fields } = token.fields as Document;
    const exp = Math.floor(Number(token.expiryTime) / 1000);
    const extras = Object.fromEntries(([["act", "act"], ["may_act", "mayAct"], ["permissions", "permissions"], ["claims", "claims"]] as const)
      .filter(([, key]) => token[key] !== null).map(([claim, key]) => [claim, token[key]!]));
    if (Object.keys(extras).length) host.evidence.measured("setAct, setMayAct, setPermissions and setClaims write claims of those names", REFRESH_SOURCE);
    const nonce = token.nonce as string | null;
    this.measured("the claims of a stateless access token and of an id token; the body's expires_in is one less than the token's");
    const claimed: Document = {
      sub: user, cts: "OAUTH2_STATELESS_GRANT", auth_level: token.authLevel as number, auditTrackingId: ids.auditTrackingId, subname: user, iss: this.issuer(request),
      tokenName: "access_token", token_type: "Bearer", authGrantId: ids.authGrantId, ...(nonce === null ? {} : { nonce }), client_id: client.id, nbf: iat,
      grant_type: grantType, scope, auth_time: authTime, realm, exp, iat, expires_in: lifetime, jti: ids.jti, ...extras, ...fields,
    };
    const accessMayAct = this.mayActScript(client, "accessTokenMayActScript");
    const sameMayAct = (): void => host.evidence.assumed("the may-act scripts of a refresh run in the order those of a code exchange do, and win over the same scripts");
    if (accessMayAct !== undefined) {
      if (held) sameMayAct();
      else host.evidence.measured("accessTokenMayActScript runs after the access token script, and can replace the may_act and act that one set", MAY_ACT_SOURCE);
      const stamped = await this.mayAct(accessMayAct, user, session, { ...base, scopes: [...scope], mayAct: token.mayAct as JsonValue, act: token.act as JsonValue }, claimed,
        ["permissions", "claims"], scopeClass);
      if ("refusal" in stamped) return stamped.refusal;
      Object.assign(claimed, stamped.claims);
    }
    const access = jwt(claimed);
    const issuesRefresh = this.issuesRefresh(client, held !== undefined), openid = answered.includes("openid");
    const acr = held ? held.acr : openid || issuesRefresh ? this.acr(client) : undefined;
    if (held && openid && this.pinned(client) !== undefined) host.evidence.assumed("the id token of a pinned client's refresh has the acr of its first");
    let idToken: string | undefined;
    if (openid) {
      const idMayAct = this.mayActScript(client, "oidcMayActScript");
      const own = this.idClaims(request, client, from, acr, access, iat);
      let stamped: Document = {};
      if (idMayAct !== undefined) {
        if (held) sameMayAct();
        else host.evidence.measured("oidcMayActScript runs next, before the claims script, and its may_act and act are the id token's, over the claims script's", MAY_ACT_SOURCE);
        const result = await this.mayAct(idMayAct, user, session, { ...base, scopes: [] }, { sub: user, subname: user, ...own }, ["nonce"], scopeClass);
        if ("refusal" in result) return result.refusal;
        stamped = result.claims;
      }
      const given = { ...base, scopes: [...scope], oidc: { sub: user, own: Object.keys(own), overrideable: this.overrideable(client) } };
      const claims = await this.claims(client, given, user, scope, session, true);
      if (!claims) return this.failure("Error running OIDC claims plugin");
      const { claims: theirs, without, refusal, orderAssumed } = claims as IdTokenClaims;
      if (refusal) {
        host.evidence.measured("a claims script's value of the wrong type for a claim AM types is a 500 server_error, and an empty sub a 400 invalid_client", OVERRIDE_SOURCE);
        if (orderAssumed) host.evidence.assumed("of several claims AM refuses, it reports the first in RFC 7519's order");
        return refusal.error === "server_error" ? this.failure(refusal.description) : this.refusal(refusal.error, refusal.description);
      }
      if (Object.hasOwn(theirs, "sid") && (held || issuesRefresh)) host.evidence.assumed("a sid that a claims script returns is the id token's only: the refresh token, and what is refreshed with it, keep AM's");
      idToken = jwt({ ...Object.fromEntries(Object.entries(own).filter(([name]) => !without.includes(name))), ...theirs, ...stamped });
      host.idm.refuseToken(idToken, "idToken");
    } else this.measured("without the openid scope there is no id token, and the claims script does not run");
    const refresh = issuesRefresh ? this.refreshToken(request, client, from, { claimed, fields, answered, acr, iat }) : undefined;
    this.grants.set(access, { id: from.authGrantId, client: client.id, session: from.session, user, scopes: scope, expires: exp * 1000 });
    host.idm.endUserToken({ user, realm: host.config.realm, scopes: scope, expired: () => host.now() >= exp * 1000 }, access);
    if (held && refresh !== undefined) held.spent ??= "used";
    return { status: 200, body: {
      access_token: access, ...(refresh === undefined ? {} : { refresh_token: refresh }), scope: answered.join(" "), ...(idToken === undefined ? {} : { id_token: idToken }), token_type: "Bearer",
      // A moment has passed since the token was made: 3599 for 3600.
      expires_in: Math.floor((Number(token.expiryTime) - nowMs - 1) / 1000), ...(nonceGiven === null ? {} : { nonce: nonceGiven }), ...(token.responseFields as Document),
    } };
  }

  /**
   * Runs a may-act script on the token whose claims are `held`, and returns the claims it stamps, or the
   * refusal. `unseen` are the names whose getField was not measured where the token has them.
   */
  private async mayAct(script: string, user: string, session: LiveSession | undefined, given: Document, held: Document, unseen: readonly string[], scopeClass: string): Promise<{ claims: Document } | { refusal: Reply }> {
    const { evidence, run } = this.host;
    const refused: Document = { scope: scopeClass, cts: "org.forgerock.am.cts.api.tokens.TokenType" };
    const names = Object.keys(held).filter((name) => !["may_act", "act"].includes(name));
    const unknown = names.filter((name) => !Object.hasOwn(refused, name) && unseen.includes(name));
    const result = await run(script, { context: "OAUTH2_MAY_ACT", user, session, given: { ...given, held: {
      values: Object.fromEntries(names.filter((name) => !unknown.includes(name) && !Object.hasOwn(refused, name)).map((name) => [name, held[name]!])),
      refused: Object.fromEntries(Object.entries(refused).filter(([name]) => names.includes(name))), unknown,
    } } });
    if (!result) return { refusal: this.failure("Error running may_act script") };
    if (typeof result.refusal === "string") {
      evidence.assumed("a may-act script whose may_act holds a Date fails a code exchange as it does a client credentials one");
      return { refusal: this.failure(result.refusal) };
    }
    const left = result.held as Document;
    for (const [name, value] of Object.entries(left)) if (JSON.stringify(value) !== JSON.stringify(held[name])) {
      if (Array.isArray(value)) evidence.assumed("a may-act script that changes an array token.getField gave it changes the claim, as a change to an object does");
      else evidence.measured("a may-act script that changes an object token.getField gave it changes the access token's claim", MAY_ACT_SOURCE);
    }
    return { claims: { ...left, ...(result.mayActPresent === true ? { may_act: result.mayAct! } : {}), ...(result.actPresent === true ? { act: result.act! } : {}) } };
  }
  /** The may-act script of a client, its own where its overrides are on, else the realm's. */
  private mayActScript(client: Client, name: "accessTokenMayActScript" | "oidcMayActScript"): string | undefined {
    const mine = this.override(client, name), realm = this.realm(`coreOAuth2Config.${name}`) ?? "";
    const own = mine !== undefined && mine !== "PROVIDER";
    if (own && NONE.includes(mine as string) && !NONE.includes(realm as string)) this.host.missing(`a client whose ${name} is empty where the realm has one`);
    if (!own && !NONE.includes(realm as string)) this.host.evidence.assumed(`the realm's ${name} runs for a client without one of its own, as a client's own does`);
    const script = own ? mine : realm;
    if (typeof script !== "string") this.host.missing(`${name}: ${JSON.stringify(script)}`);
    return NONE.includes(script) ? undefined : script;
  }

  /** AM's own claims of an id token, `sub` and `subname` apart. */
  private idClaims(request: OAuthRequest, client: Client, from: Source, acr: string | undefined, access: string, iat: number): Document {
    const host: OAuthHost = this.host;
    const algorithm = this.value(client, "signEncOAuth2ClientConfig", "idTokenSignedResponseAlg");
    if (algorithm !== undefined && algorithm !== "RS256") host.missing(`idTokenSignedResponseAlg: ${String(algorithm)}`);
    if (this.value(client, "signEncOAuth2ClientConfig", "idTokenEncryptionEnabled") === true) host.missing("an encrypted id token");
    if (this.provider("advancedOIDCConfig.alwaysAddClaimsToToken", client, "alwaysAddClaimsToToken") !== true) host.missing("alwaysAddClaimsToToken false: which claims the id token then has");
    const { code } = from;
    return {
      at_hash: halfHash(access), auditTrackingId: trackingId(), iss: this.issuer(request), tokenName: "id_token", ...(code?.nonce === undefined ? {} : { nonce: code.nonce }), sid: from.sid,
      aud: client.id, ...(code ? { c_hash: halfHash(code.text) } : {}), ...(acr === undefined ? {} : { acr }), "org.forgerock.openidconnect.ops": from.ops, ...(code?.state === undefined ? {} : { s_hash: halfHash(code.state) }), azp: client.id,
      auth_time: from.authTime, realm: `/${host.config.realm}`, exp: iat + this.seconds(client, "jwtTokenLifetime", "coreOIDCConfig.jwtTokenLifetime", "coreOpenIDClientConfig"), tokenType: "JWTToken", iat,
    };
  }
  /** The acr of an authorization's id and refresh tokens. */
  private acr(client: Client): string | undefined {
    const { evidence } = this.host, pinned = this.pinned(client) !== undefined;
    if (pinned) evidence.measured("the id token of a client with a treeName has the first of its defaultAcrValues as acr, or no acr", PINNED_SOURCE);
    else evidence.assumed("the acr of an id token is \"0\", as after a journey that left the authentication level at 0");
    const acr = pinned ? this.texts(client, "coreOpenIDClientConfig", "defaultAcrValues")[0] : "0", mapping = this.realm("advancedOIDCConfig.loaMapping");
    if (pinned && acr !== undefined && (!isDocument(mapping) || Object.hasOwn(mapping, acr))) evidence.assumed("the first of a pinned client's defaultAcrValues is the acr when the realm's loaMapping has it too");
    return acr;
  }

  /** The claims of AM's own that a claims script may replace: the client's list where its overrides are on, else the realm's. */
  private overrideable(client: Client): string[] {
    const mine = this.override(client, "overrideableOIDCClaims"), found = mine ?? this.realm("coreOIDCConfig.overrideableOIDCClaims") ?? [];
    const names = isDocument(found) && Object.keys(found).length === 0 ? [] : found;
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) this.host.missing(`OAuth2 client ${client.id}: overrideableOIDCClaims that is not a list of strings`);
    if (mine === undefined && names.length > 0) this.host.evidence.assumed("the realm's overrideableOIDCClaims works as a client's does");
    this.host.evidence.measured("a claims script's value replaces one of AM's own claims only when overrideableOIDCClaims names it", OVERRIDE_SOURCE);
    return names as string[];
  }

  /** What the claims script gives the id token (`IdTokenClaims`), or userinfo; undefined when it threw. */
  private async claims(client: Client, given: Document, user: string, scopes: readonly string[], session: LiveSession | undefined, idToken: boolean): Promise<Document | undefined> {
    const script = this.plugin(client, "oidcClaims");
    if (script !== undefined) {
      const result = await this.host.run(script, { context: "OIDC_CLAIMS", user, session, given, idToken });
      if (result?.returned === "none" && !idToken) this.host.evidence.assumed("userinfo when the claims script returns no values is {}");
      return result && (idToken ? result.token : result.userinfo) as Document;
    }
    const profile = scopes.find((scope) => PROFILE_SCOPES.includes(scope));
    if (profile !== undefined) this.host.missing(`the claims of scope ${profile} without a claims script: configure oidcClaimsScript`);
    const none = { sub: user, subname: user };
    return idToken ? { claims: none, without: [], refusal: null, orderAssumed: false } : none;
  }

  // --- userinfo ---

  private async userinfo(request: OAuthRequest): Promise<Reply> {
    const host: OAuthHost = this.host;
    if (request.rawBody || request.form) host.missing("userinfo with a body");
    this.parameters({ ...request, method: "GET" }, [], "userinfo");
    const sent = this.header(request, "authorization");
    const token = /^bearer\s+(\S+)$/i.exec(sent ?? "")?.[1];
    const grant = token === undefined ? undefined : this.grants.get(token);
    if (!grant || grant.revoked || host.now() >= grant.expires) {
      this.measured("userinfo without a live access token is 401 invalid_token");
      return { status: 401, body: { error_description: "The access token provided is expired, revoked, malformed, or invalid for other reasons.", error: "invalid_token" } };
    }
    if (!host.idm.readIdentity(this.users(), grant.user)) host.missing("userinfo for a user who is no longer in the IDM records");
    const client = this.client(grant.client)!;
    const format = this.value(client, "signEncOAuth2ClientConfig", "userinfoResponseFormat");
    if (format !== undefined && format !== "JSON") host.missing(`userinfoResponseFormat: ${String(format)}`);
    if (!host.live(grant.session)) host.evidence.measured("userinfo still answers after the session the token came from has ended", REFRESH_SOURCE);
    this.measured("userinfo runs the claims script again, with no session and no request parameters, and sends the values it returns, nulls included");
    const claims = await this.claims(client, {
      realm: `/${host.config.realm}`, scopes: [...grant.scopes], oidc: { sub: grant.user }, client: this.clientSeed(client),
      request: { params: {}, headers: this.headers(request), uri: this.rooted(request) },
    }, grant.user, grant.scopes, undefined, false);
    if (!claims) host.missing("userinfo when the claims script throws");
    return { status: 200, body: claims };
  }

  // --- configuration ---

  private client(id: string): Client | undefined {
    const { oauthClients } = this.host.config;
    if (!oauthClients) this.host.missing("OAuth2 clients: pass the realm's as `oauthClients` of JourneyConfig");
    if (!Object.hasOwn(oauthClients, id)) return undefined;
    const client = { id, doc: oauthClients[id] as Document };
    const status = this.value(client, "coreOAuth2ClientConfig", "status");
    if (status !== undefined && status !== "Active") this.host.missing(`OAuth2 client ${id}: status ${String(status)}`);
    return client;
  }
  /** Whether a client sends its secret as HTTP Basic. */
  sendsBasic(id: string): boolean {
    const client = this.client(id);
    return client !== undefined && this.value(client, "advancedOAuth2ClientConfig", "tokenEndpointAuthMethod") === "client_secret_basic";
  }
  /** The redirect URI of a client that registers one, which an application would send. */
  redirectUri(id: string): string | undefined {
    const client = this.client(id);
    const registered = client ? this.texts(client, "coreOAuth2ClientConfig", "redirectionUris") : [];
    return registered.length === 1 ? registered[0] : undefined;
  }
  private checkSettings(client: Client): void {
    const check = (name: string, value: JsonValue | undefined, accepted: readonly JsonValue[]): void => {
      if (value !== undefined && !accepted.some((one) => JSON.stringify(one) === JSON.stringify(value)))
        this.host.missing(`OAuth2 client ${client.id} with ${name} ${JSON.stringify(value)}`);
    };
    for (const [path, accepted] of CLIENT_SETTINGS) {
      const [block, key] = path.split(".") as [string, string];
      check(key, this.value(client, block, key), accepted);
    }
    for (const [path, override, accepted] of PROVIDER_SETTINGS) {
      const mine = this.override(client, override);
      check(path.split(".")[1]!, mine === undefined || mine === "PROVIDER" ? this.realm(path) : mine, accepted);
    }
    const grants = this.realm("advancedOAuth2Config.grantTypes");
    if (Array.isArray(grants) && !grants.includes("authorization_code")) this.host.missing("a realm whose grantTypes lack authorization_code");
  }
  /** A client setting. AM exports most of them as `{ inherited, value }`. */
  private value(client: Client, block: string, key: string): JsonValue | undefined {
    const found = own(own(client.doc, block) as Document | undefined, key);
    const value = isDocument(found) && Object.hasOwn(found, "inherited") ? found.value : found;
    return value === undefined || value === null ? undefined : this.host.resolve(value) as JsonValue;
  }
  private texts(client: Client, block: string, key: string): string[] {
    const value = this.value(client, block, key) ?? [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) this.host.missing(`OAuth2 client ${client.id}: ${key} that is not a list of strings`);
    return value as string[];
  }
  /** A realm setting, or the client's own where its overrides are on and have one. */
  private provider(path: string, client?: Client, override?: string): JsonValue {
    const found = (client && this.override(client, override)) ?? this.realm(path);
    if (found !== undefined) return found;
    const value = PROVIDER_DEFAULTS[path]!;
    this.host.evidence.assumed(`oauthProvider has no ${path}; taken as ${JSON.stringify(value)}`);
    return value;
  }
  /** A client's own value for a realm setting, where its overrides are on. */
  private override(client: Client, key: string | undefined): JsonValue | undefined {
    return key !== undefined && this.value(client, "overrideOAuth2ClientConfig", "providerOverridesEnabled") === true
      ? this.value(client, "overrideOAuth2ClientConfig", key) : undefined;
  }
  private realm(path: string): JsonValue | undefined {
    const [block, key] = path.split(".") as [string, string];
    const found = own(own(this.host.config.oauthProvider as Document | undefined, block) as Document | undefined, key);
    return found === undefined || found === null ? undefined : this.host.resolve(found) as JsonValue;
  }
  /** A client's lifetime in seconds, or the realm's where the client's is 0 or absent. */
  private seconds(client: Client, key: string, path: string, block = "coreOAuth2ClientConfig"): number {
    const mine = this.value(client, block, key);
    const value = mine === undefined || mine === 0 ? this.provider(path) : mine;
    if (!Number.isSafeInteger(value) || (value as number) <= 0) this.host.missing(`OAuth2 client ${client.id}: ${key} ${JSON.stringify(value)}`);
    return value as number;
  }
  /** The id of the script a plugin point runs for this client, or undefined when there is none. */
  private plugin(client: Client, point: "accessTokenModification" | "oidcClaims"): string | undefined {
    const host: OAuthHost = this.host;
    const overrides = this.value(client, "overrideOAuth2ClientConfig", "providerOverridesEnabled") === true
      ? own(client.doc, "overrideOAuth2ClientConfig") as Document : undefined;
    const theirs = own(overrides, `${point}PluginType`);
    const mine = overrides && theirs !== undefined && theirs !== "PROVIDER";
    const from = mine ? overrides : own(host.config.oauthProvider as Document | undefined, "pluginsConfig") as Document | undefined;
    if (!from) {
      if (!host.config.oauthProvider) host.missing("the realm's OAuth2 provider, which names the scripts to run: pass it as `oauthProvider` of JourneyConfig");
      return undefined;
    }
    const type = own(from, `${point}PluginType`), script = own(from, `${point}Script`);
    if (type !== undefined && type !== "SCRIPTED") host.missing(`OAuth2 ${point}PluginType: ${String(type)}`);
    return typeof script === "string" && script !== "" && script !== "[Empty]" ? script : undefined;
  }
  private clientSeed(client: Client): Document {
    if (this.texts(client, "advancedOAuth2ClientConfig", "customProperties").length)
      this.host.missing(`OAuth2 client ${client.id}: customProperties, as clientProperties has them`);
    return { clientId: client.id, redirectUris: this.texts(client, "coreOAuth2ClientConfig", "redirectionUris"), customProperties: {} };
  }

  /** Whether a code exchange, or a refresh, gives a refresh token. */
  private issuesRefresh(client: Client, refreshed: boolean): boolean {
    const name = refreshed ? "issueRefreshTokenOnRefreshedToken" : "issueRefreshToken";
    this.host.evidence.measured("a client with the refresh_token grant gets a refresh token, unless its issueRefreshToken is off, or issueRefreshTokenOnRefreshedToken for a refresh, which leaves the old one to use again", REFRESH_SOURCE);
    if (!this.texts(client, "advancedOAuth2ClientConfig", "grantTypes").includes("refresh_token")) return false;
    const issues = this.provider(`coreOAuth2Config.${name}`, client, name) === true;
    if (!issues && this.override(client, name) === undefined) this.host.evidence.assumed(`the realm's ${name} turned off works as a client's does`);
    return issues;
  }
  /** Makes the refresh token of an access token whose claims are `claimed`, of which `fields` are a script's or carried. */
  private refreshToken(request: OAuthRequest, client: Client, from: Source, { claimed, fields, answered, acr, iat }:
    { claimed: Document; fields: Document; answered: readonly string[]; acr: string | undefined; iat: number }): string {
    const { evidence } = this.host, { user, authGrantId, authTime, sid, ops, session } = from;
    const lifetime = this.value(client, "coreOAuth2ClientConfig", "refreshTokenLifetime") === -1 ? UNLIMITED : this.seconds(client, "refreshTokenLifetime", "coreOAuth2Config.refreshTokenLifetime");
    const { aud: _aud, ...theirs } = fields;
    const claims = this.persistent(theirs), scopes = from.held?.scopes ?? answered;
    if (Object.entries(claims).some(([name, value]) => JSON.stringify(value) !== JSON.stringify(claimed[name])))
      evidence.assumed("a change that a may-act script makes to a claim persistentClaims names is not in the refresh token");
    if (claimed.act === null || claimed.may_act === null) evidence.assumed("an act or may_act that a may-act script sets to null is left out of the refresh token");
    evidence.measured("the claims of a refresh token, which has its access token's act, may_act, claims and auth_level, but not its aud, nonce, permissions or expiry", REFRESH_SOURCE);
    const openid = scopes.includes("openid"), authLevel = claimed.auth_level as number, act = claimed.act ?? null, mayAct = claimed.may_act ?? null;
    const text = jwt({
      sub: user, cts: "OAUTH2_STATELESS_GRANT", auth_level: authLevel, auditTrackingId: trackingId(), subname: user, iss: this.issuer(request), tokenName: "refresh_token", token_type: "Bearer",
      authGrantId, client_id: client.id, ...(openid ? { sid } : {}), aud: client.id, ...(acr === undefined ? {} : { acr }), nbf: iat, ...(openid ? { ops } : {}), grant_type: from.grantType, scope: [...scopes],
      auth_time: authTime, realm: `/${this.host.config.realm}`, exp: iat + lifetime, iat, expires_in: lifetime, jti: opaque(),
      ...(act === null ? {} : { act }), ...(mayAct === null ? {} : { may_act: mayAct }), ...(claimed.claims === undefined ? {} : { claims: claimed.claims }), ...claims,
    });
    this.refreshes.set(text, { client: client.id, user, scopes: [...scopes], authGrantId, authTime, authLevel, sid, ops, session, acr, act, mayAct, claims, expires: (iat + lifetime) * 1000 });
    return text;
  }
  /** Those of `claims` that the realm's persistentClaims has a refresh token carry. */
  private persistent(claims: Document): Document {
    const { evidence } = this.host, found = this.realm("advancedOAuth2Config.persistentClaims");
    if (found === undefined && !Object.keys(claims).length) return {};
    const listed = found ?? this.provider("advancedOAuth2Config.persistentClaims"), names = isDocument(listed) && !Object.keys(listed).length ? [] : listed;
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || name === "")) this.host.missing("the realm's persistentClaims that is not a list of claim names");
    if (names.length) evidence.measured("a claim that a script set and the realm's persistentClaims names is in the refresh token, and in the access tokens refreshed with it before their script runs; one it does not name is dropped", PERSISTENT_SOURCE);
    if (names.some((name) => STANDARD_CLAIMS.includes(name as string))) evidence.measured("a claim of AM's own in persistentClaims changes nothing", PERSISTENT_SOURCE);
    if (names.some((name) => OTHER_CLAIMS.includes(name as string))) evidence.assumed("every claim of AM's own in persistentClaims changes nothing, as those that were tried do");
    const kept = Object.entries(claims).filter(([name]) => names.includes(name)), taken = kept.find(([name]) => REFRESH_CLAIMS.includes(name));
    if (taken) this.host.missing(`persistentClaims with a ${taken[0]} that a script set, which AM's own refresh token has too`);
    return Object.fromEntries(kept);
  }

  private authenticated(request: OAuthRequest, given: Readonly<Record<string, string>>): Client | Reply {
    const host: OAuthHost = this.host;
    const basic = /^basic\s+(\S+)$/i.exec(this.header(request, "authorization") ?? "")?.[1];
    if (basic === undefined && this.header(request, "authorization") !== undefined) host.missing("access_token with an Authorization header that is not Basic");
    const [name = "", ...rest] = basic === undefined ? [] : Buffer.from(basic, "base64").toString("utf8").split(":");
    const plain = (text: string): string => {
      try { return decodeURIComponent(text.replace(/\+/g, " ")); } catch { return host.missing("a Basic credential that is not form-encoded"); }
    };
    const id = basic === undefined ? given.client_id : plain(name);
    if (id === undefined) host.missing("access_token without a client_id");
    const client = this.client(id);
    if (!client) return this.refusal(...BAD_CLIENT);
    if (this.value(client, "coreOAuth2ClientConfig", "clientType") === "Public") {
      if (basic !== undefined || given.client_secret !== undefined) host.missing("a secret from a public client");
      host.evidence.measured("a public client exchanges a code, and refreshes, with its client_id alone", REFRESH_SOURCE);
      return client;
    }
    const method = this.value(client, "advancedOAuth2ClientConfig", "tokenEndpointAuthMethod");
    if (method !== "client_secret_post" && method !== "client_secret_basic") host.missing(`OAuth2 client ${id}: tokenEndpointAuthMethod ${String(method)}`);
    if (basic !== undefined && method === "client_secret_post") {
      this.measured("HTTP Basic from a client_secret_post client is 401 invalid_client");
      return this.refusal("invalid_client", "Invalid authentication method for accessing this endpoint.", 401);
    }
    if (method === "client_secret_basic") {
      if (basic === undefined) host.missing("a client_secret_basic client that does not send HTTP Basic");
      host.evidence.assumed("a client_secret_basic client's HTTP Basic is checked as a posted secret is");
    }
    if (!Object.hasOwn(host.secrets, id)) host.missing(`the secret of OAuth2 client ${id}: an export has none, so pass it in \`oauthSecrets\` of the journey options`);
    return (basic === undefined ? given.client_secret : plain(rest.join(":"))) === host.secrets[id] ? client : this.refusal(...BAD_CLIENT);
  }

  // --- the request ---

  private users(): string { return `managed/${this.host.config.realm}_user`; }
  /** The `_id` of a session's user, by its own record or by the IDM user its UserToken names. */
  private user(session: LiveSession): string {
    const named = session.properties.UserId ?? session.properties.UserToken;
    const ids = named === undefined ? [] : this.host.idm.identities(this.users(), named);
    if (ids.length !== 1) this.host.missing("the user of a session: exactly one IDM record must have its UserId, or its UserToken as userName");
    // A fixture's properties are the test's own, and one it left out is not known.
    if (!session.fixture) session.properties.UserId ??= ids[0]!;
    return ids[0]!;
  }
  /** The form or query, each parameter once. One that is not `known` is a fault, since AM may well read it, except where nothing else is read. */
  private parameters(request: OAuthRequest, known: readonly string[] | undefined, endpoint: string): Record<string, string> {
    const host: OAuthHost = this.host;
    const pairs: [string, string][] = [];
    const authorize = endpoint === "authorize";
    for (const [key, value] of Object.entries(request.query ?? {})) for (const one of typeof value === "string" ? [value] : value) pairs.push([key, one]);
    if (request.method === "POST") {
      if (pairs.length && !authorize) host.missing(`OAuth2 ${endpoint} by POST with query parameters`);
      for (const [key, value] of request.form ? Object.entries(request.form) : new URLSearchParams(request.rawBody ?? "")) {
        const queried = pairs.find(([name]) => name === key)?.[1];
        if (authorize && key === "TxId" && queried === undefined) {
          host.evidence.measured("authorize reads TxId from its query alone, so one in the form changes nothing", PINNED_SOURCE);
          continue;
        }
        if (authorize && (key === "TxId" || key === "oauthObjectKey") && queried === value) {
          host.evidence.measured("TxId and oauthObjectKey may be in the form as well as the query", PINNED_SOURCE);
          continue;
        }
        pairs.push([key, value]);
      }
    }
    const out: Record<string, string> = {}, seen = new Set<string>();
    for (const [key, value] of pairs) {
      if (known && !known.includes(key)) host.missing(`OAuth2 ${endpoint} parameter: ${key}`);
      if (seen.has(key)) host.missing(`OAuth2 ${endpoint} parameter sent twice: ${key}`);
      seen.add(key);
      if (value === "") {
        if (key !== "scope" && !(authorize && key === "response_type") && !(!known && key === "refresh_token")) host.missing(`OAuth2 ${endpoint} parameter with no value: ${key}`);
        continue;
      }
      out[key] = value;
    }
    return out;
  }
  private header(request: OAuthRequest, name: string): string | undefined {
    return Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1][0];
  }
  private headers(request: OAuthRequest): Record<string, string[]> {
    return Object.fromEntries(Object.entries(request.headers ?? {}).map(([key, value]) => [key, [...value]]));
  }
  private rooted(request: OAuthRequest): string { return request.path.startsWith("/am/") ? request.path : `/am/${request.path.replace(/^\//, "")}`; }
  /** AM writes the port of its own URLs, 443 included. */
  private withPort(url: URL): string {
    return url.port ? url.href : url.href.replace(url.host, `${url.host}:${url.protocol === "http:" ? 80 : 443}`);
  }
  private absolute(request: OAuthRequest, path: string): string { return this.withPort(new URL(path, this.host.origin(request))); }
  private issuer(request: OAuthRequest): string { return this.absolute(request, `/am/oauth2/realms/root/realms/${this.host.config.realm}`); }

  // --- replies ---

  private refusals(behaviour: string): void { this.host.evidence.measured(behaviour, REFUSALS_SOURCE); }
  private measured(behaviour: string): void { this.host.evidence.measured(behaviour, OAUTH_SOURCE); }
  private redirect(location: string): Reply { return { status: 302, body: null, rawBody: "", headers: { location } }; }
  private refusal(error: string, description: string, status = 400): Reply { return { status, body: { error_description: description, error } }; }
  private failure(description: string): Reply { return this.refusal("server_error", description, 500); }
  private page(request: OAuthRequest, message: string, description?: string, status = 400): Reply {
    const error = { ...(description === undefined ? {} : { description }), message };
    return { status, body: null, headers: { "content-type": "text/html;charset=UTF-8" }, rawBody:
      `<!DOCTYPE html><html><head><title>OAuth2 Error Page</title></head><body>Loading...<script>pageData = ${JSON.stringify({ realm: `/${this.host.config.realm}`, baseUrl: this.absolute(request, "/am/OAuth2_XUI/"), error })}</script></body></html>` };
  }
}
