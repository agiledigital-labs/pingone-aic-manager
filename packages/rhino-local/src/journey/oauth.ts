/**
 * AM's OAuth2 endpoints for a journey's session: `authorize`, `access_token` and `userinfo` of the
 * authorization code grant, with the realm's or the client's next-gen claims and access-token scripts.
 *
 * Measured 2026-12-27 with a throwaway client (docs/api/05-oauth2-oidc.md, "Authorization code from a
 * journey session"). Another grant, response type or endpoint is a fault, and so is a setting whose
 * effect was not seen.
 */
import { createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID, sign, type KeyObject } from "node:crypto";
import { isDocument } from "../idm/document.ts";
import type { IdmEmulator } from "../idm/emulator.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { Document } from "../idm/types.ts";
import type { JsonValue } from "../protocol.ts";
import type { JourneyConfig } from "./config.ts";
import type { AuthenticateResult, OAuthRequest } from "./types.ts";

export const OAUTH_SOURCE = "docs/api/05-oauth2-oidc.md (Authorization code from a journey session, 2026-12-27)";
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
  /** Minutes, where a journey set them. */
  readonly maxSessionTime?: number;
  readonly maxIdleTime?: number;
  /** Epoch milliseconds of its last use. */
  used: number;
};
/** The realm defaults, in minutes (docs/api/25, "Set Session Properties"). */
const MAX_SESSION_TIME = 120, MAX_IDLE_TIME = 45;
export function liveSession(properties: Record<string, string>, nowMs: number, fixture: boolean, limits: { maxSessionTime?: number; maxIdleTime?: number } = {}): LiveSession {
  return { properties, authTime: Math.floor(nowMs / 1000), fixture, sid: trackingId(), ops: randomBytes(32).toString("base64"), used: nowMs,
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

export type OAuthContext = "OIDC_CLAIMS" | "OAUTH2_ACCESS_TOKEN_MODIFICATION";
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
  /** The access token it was exchanged for, or that an exchange of it failed. */
  spent?: { token: string } | "failed";
};
type Grant = { readonly client: string; readonly session: string; readonly user: string; readonly scopes: readonly string[]; readonly expires: number; revoked?: boolean };
type Client = { readonly id: string; readonly doc: Document };

const base64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");
const trackingId = (): string => `${randomUUID()}-${randomInt(1_000_000, 10_000_000)}`;
const opaque = (): string => randomBytes(20).toString("base64url");
/** OpenID Connect's half hash, as `at_hash`, `c_hash` and `s_hash` carry it. */
const halfHash = (value: string): string => createHash("sha256").update(value).digest().subarray(0, 16).toString("base64url");
const words = (value: string | undefined): string[] => [...new Set((value ?? "").split(" ").filter((word) => word !== ""))];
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
  "coreOIDCConfig.jwtTokenLifetime": 3600,
  "consent.clientsCanSkipConsent": true,
  "advancedOAuth2Config.codeVerifierEnforced": "false",
  "advancedOAuth2Config.tokenSigningAlgorithm": "RS256",
  "advancedOAuth2Config.tokenEncryptionEnabled": false,
  "advancedOIDCConfig.alwaysAddClaimsToToken": true,
};
/**
 * Settings that change what an exchange does in a way nothing here models, with the values that leave
 * it as measured. One left out is AM's default, which is among them.
 */
const NONE = ["", "[Empty]"], NOT = [false], JAVA = ["PROVIDER", "JAVA"], NO_ITEMS = [[], {}];
const CLIENT_SETTINGS: readonly (readonly [string, readonly JsonValue[]])[] = [
  ["coreOAuth2ClientConfig.loopbackInterfaceRedirection", NOT],
  ["advancedOAuth2ClientConfig.treeName", NONE],
  ["advancedOAuth2ClientConfig.subjectType", ["Public", "public"]],
  ["advancedOAuth2ClientConfig.mixUpMitigation", NOT],
  ["advancedOAuth2ClientConfig.require_pushed_authorization_requests", NOT],
  ["coreOpenIDClientConfig.defaultMaxAgeEnabled", NOT],
  ["coreOpenIDClientConfig.defaultAcrValues", NO_ITEMS],
  ["signEncOAuth2ClientConfig.mTLSCertificateBoundAccessTokens", NOT],
];
/** The realm's, with the name a client overrides it by. */
const PROVIDER_SETTINGS: readonly (readonly [string, string | undefined, readonly JsonValue[]])[] = [
  ["coreOAuth2Config.accessTokenMayActScript", "accessTokenMayActScript", NONE],
  ["coreOAuth2Config.oidcMayActScript", "oidcMayActScript", NONE],
  ["pluginsConfig.validateScopePluginType", "validateScopePluginType", JAVA],
  ["pluginsConfig.authorizeEndpointDataProviderPluginType", "authorizeEndpointDataProviderPluginType", JAVA],
  ["coreOAuth2Config.usePolicyEngineForScope", "usePolicyEngineForScope", NOT],
  ["coreOAuth2Config.macaroonTokensEnabled", undefined, NOT],
  ["coreOIDCConfig.overrideableOIDCClaims", "overrideableOIDCClaims", NO_ITEMS],
  ["consent.enableRemoteConsent", "enableRemoteConsent", NOT],
  ["advancedOAuth2Config.requirePushedAuthorizationRequests", undefined, NOT],
  ["advancedOAuth2Config.persistentClaims", undefined, NO_ITEMS],
  ["advancedOAuth2Config.includeSubnameInTokenClaims", undefined, [true]],
  ["advancedOAuth2Config.includeClientIdClaimInStatelessTokens", undefined, [true]],
  ["advancedOIDCConfig.amrMappings", undefined, NO_ITEMS],
  ["advancedOIDCConfig.defaultACR", undefined, NO_ITEMS],
  ["advancedOIDCConfig.storeOpsTokens", undefined, [true]],
];
const AUTHORIZE_PARAMETERS = ["client_id", "response_type", "redirect_uri", "scope", "state", "nonce", "code_challenge", "code_challenge_method", "decision", "csrf"];
const TOKEN_PARAMETERS = ["grant_type", "code", "redirect_uri", "client_id", "client_secret", "code_verifier"];
const GRANTS = ["authorization_code", "client_credentials", "password", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code",
  "urn:ietf:params:oauth:grant-type:jwt-bearer", "urn:ietf:params:oauth:grant-type:token-exchange", "urn:ietf:params:oauth:grant-type:saml2-bearer",
  "urn:ietf:params:oauth:grant-type:uma-ticket", "urn:openid:params:grant-type:ciba"];
/** Scopes whose claims come from the realm's own claims script. */
const PROFILE_SCOPES = ["profile", "email", "address", "phone"];
const BAD_GRANT = ["invalid_grant", "The provided access grant is invalid, expired, or revoked."] as const;
const BAD_CLIENT = ["invalid_client", "Client authentication failed"] as const;
const BAD_REDIRECT = ["redirect_uri_mismatch", "The redirection URI provided does not match a pre-registered value."] as const;

export class OAuth {
  private readonly host: OAuthHost;
  private codes = new Map<string, Code>();
  private grants = new Map<string, Grant>();
  constructor(host: OAuthHost) { this.host = host; }
  inherit(parent: OAuth): void {
    this.codes = structuredClone(parent.codes);
    this.grants = structuredClone(parent.grants);
  }

  /** `session` stands for the session cookie. */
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
    if (clientId === undefined) host.missing("authorize without a client_id");
    const client = this.client(clientId);
    this.measured("an unknown client, or a redirect_uri the client does not register, is a 400 error page; other refusals go to the redirect_uri as error, error_description, iss and state");
    if (!client) return this.page(request, ...BAD_CLIENT);
    this.checkSettings(client);
    const registered = this.texts(client, "coreOAuth2ClientConfig", "redirectionUris");
    const target = given.redirect_uri ?? (registered.length === 1 ? registered[0]! : host.missing("authorize without a redirect_uri for a client that does not register exactly one"));
    if (!registered.includes(target)) return this.page(request, ...BAD_REDIRECT);
    const back = (values: Readonly<Record<string, string | undefined>>): Reply => {
      const url = new URL(target);
      for (const [key, value] of Object.entries(values)) if (value !== undefined) url.searchParams.append(key, value);
      return this.redirect(url.href);
    };
    const refuse = (error: string, description: string): Reply => back({ error_description: description, iss: this.issuer(request), state: given.state, error });
    if (given.response_type === undefined) host.missing("authorize without a response_type");
    const session = host.session(request, sessionToken);
    const allowed = this.texts(client, "coreOAuth2ClientConfig", "scopes").map((scope) => scope.split("|")[0]!);
    const asked = words(given.scope);
    const scopes = asked.length ? asked : this.texts(client, "coreOAuth2ClientConfig", "defaultScopes").map((scope) => scope.split("|")[0]!);
    const badType = !this.texts(client, "advancedOAuth2ClientConfig", "responseTypes").includes(given.response_type);
    const badScope = !scopes.length || scopes.some((scope) => !allowed.includes(scope));
    const badCsrf = request.method === "POST" && given.csrf !== session?.token, denied = request.method === "POST" && given.decision !== "allow";
    this.oneOf([badType, !session || badCsrf, badScope, denied], !badType && (session ? given.csrf === undefined : !denied && given.csrf !== undefined));
    if (badType) return refuse("unsupported_response_type", "Client does not support this response type.");
    if (given.response_type !== "code") host.missing(`authorize response_type: ${given.response_type}`);
    if (!session) {
      const at = this.absolute(request, this.rooted(request));
      if (request.method === "GET") host.evidence.assumed("the goto of a GET authorize without a session keeps its query");
      const query = request.method === "GET" ? new URLSearchParams(Object.entries(given)).toString() : "";
      const login = new URL(this.absolute(request, "/am/UI/Login"));
      login.search = new URLSearchParams({ realm: `/${host.config.realm}`, goto: query ? `${at}?${query}` : at }).toString();
      this.measured("authorize without a live session goes to the login page, with itself as goto");
      return this.redirect(this.withPort(login));
    }
    session.live.used = host.now();
    if (request.method === "POST") this.measured("a POST to authorize needs decision=allow and the session's token as csrf, consent implied or not; a missing or wrong csrf is a 400 error page");
    if (badCsrf) return this.page(request, "bad_request");
    if (!scopes.length) return refuse("invalid_scope", "No scope requested and no default scope configured");
    if (!asked.length) host.evidence.assumed("authorize without a scope grants the client's defaultScopes");
    if (badScope) return refuse("invalid_scope", "Unknown/invalid scope(s)");
    if (denied) return refuse("access_denied", "Resource Owner did not authorize the request");
    if (request.method === "GET") {
      if (this.value(client, "advancedOAuth2ClientConfig", "isConsentImplied") !== true || this.provider("consent.clientsCanSkipConsent", client, "clientsCanSkipConsent") !== true)
        host.missing("the consent page: a GET needs the client's isConsentImplied and clientsCanSkipConsent (its own where its overrides are on, else the realm's); POST authorize with decision=allow and csrf=<the session> instead");
      if ((given.decision ?? given.csrf) !== undefined) this.measured("a GET of authorize ignores decision and csrf, a denial too");
    }
    if (given.code_challenge === undefined && given.code_challenge_method !== undefined) host.missing("authorize with a code_challenge_method and no code_challenge");
    const method = given.code_challenge_method ?? "plain";
    if (given.code_challenge !== undefined && method !== "plain" && method !== "S256") host.missing(`code_challenge_method: ${method}`);
    if (given.code_challenge === undefined && this.provider("advancedOAuth2Config.codeVerifierEnforced") !== "false")
      host.missing("authorize without a code_challenge where the realm's codeVerifierEnforced is not \"false\"");
    const code = opaque();
    this.codes.set(code, {
      client: client.id, session: session.token, user: this.user(session.live), scopes, redirectUri: given.redirect_uri, nonce: given.nonce, state: given.state,
      challenge: given.code_challenge === undefined ? undefined : { value: given.code_challenge, method },
      expires: host.now() + this.seconds(client, "authorizationCodeLifetime", "coreOAuth2Config.codeLifetime") * 1000,
    });
    this.measured("authorize answers 302 to the redirect_uri with code, iss, state and client_id, by GET or POST, as often as a session asks");
    return back({ code, iss: this.issuer(request), state: given.state, client_id: client.id });
  }

  /** Labels the refusal of a request with more than one thing wrong, unless AM was asked with those two. */
  private oneOf(wrong: readonly boolean[], tried = false): void {
    if (!tried && wrong.filter(Boolean).length > 1) this.host.evidence.assumed("which of two things wrong with one authorize or access_token request is reported");
  }

  // --- access_token ---

  private async exchange(request: OAuthRequest): Promise<Reply> {
    const host: OAuthHost = this.host;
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
      this.measured("exchanging a code again is refused and revokes the access token it gave");
      this.oneOf([true, host.now() >= code.expires]);
      const { token } = code.spent;
      const grant = this.grants.get(token);
      if (grant) grant.revoked = true;
      host.idm.refuseToken(token, "revoked");
      return this.refusal(...BAD_GRANT);
    }
    code.spent = "failed";
    if (code.client !== client.id) {
      host.evidence.assumed("a code of another client is refused as an unknown one is");
      return this.refusal(...BAD_GRANT);
    }
    const sent = code.challenge?.method === "S256" && given.code_verifier !== undefined ? createHash("sha256").update(given.code_verifier).digest("base64url") : given.code_verifier;
    this.oneOf([host.now() >= code.expires, given.redirect_uri !== code.redirectUri, code.challenge !== undefined && sent !== code.challenge.value, !host.live(code.session)]);
    if (host.now() >= code.expires) return this.refusal("invalid_grant", "Authorization code expired.");
    if (given.redirect_uri !== code.redirectUri)
      return given.redirect_uri === undefined || code.redirectUri === undefined ? this.refusal(...BAD_GRANT) : this.refusal(...BAD_REDIRECT);
    if (code.challenge) {
      if (given.code_verifier === undefined) return this.refusal("invalid_grant", "code_verifier parameter required");
      if (sent !== code.challenge.value) return this.refusal(...BAD_GRANT);
    } else if (given.code_verifier !== undefined) host.missing("a code_verifier for a code that had no code_challenge");
    const session = host.live(code.session);
    if (!session) {
      this.measured("a code whose session has ended is a 500 server_error");
      return this.failure("Invalid session ID.Session not found. This likely means it has expired and been removed.");
    }
    session.used = host.now();
    return this.issue(request, given, client, given.code, code, session);
  }

  private async issue(request: OAuthRequest, given: Readonly<Record<string, string>>, client: Client, codeText: string, code: Code, session: LiveSession): Promise<Reply> {
    const host: OAuthHost = this.host, realm = `/${host.config.realm}`;
    const nowMs = host.now(), iat = Math.floor(nowMs / 1000);
    if (!host.idm.readIdentity(this.users(), code.user)) host.missing("a code exchange for a user who is no longer in the IDM records");
    if (this.provider("coreOAuth2Config.statelessTokensEnabled", client, "statelessTokensEnabled") !== true) host.missing("statelessTokensEnabled false: AM's opaque access tokens");
    if (this.provider("advancedOAuth2Config.tokenSigningAlgorithm") !== "RS256") host.missing("an access token signing algorithm that is not RS256");
    if (this.provider("advancedOAuth2Config.tokenEncryptionEnabled", client, "tokenEncryptionEnabled") !== false) host.missing("encrypted access tokens");
    const lifetime = this.seconds(client, "accessTokenLifetime", "coreOAuth2Config.accessTokenLifetime");
    const base = {
      realm, scopes: [...code.scopes],
      client: this.clientSeed(client),
      request: { params: Object.fromEntries(hashOrder(Object.keys(given)).filter((key) => key !== "client_secret").map((key) => [key, [given[key]!]])), headers: this.headers(request), uri: this.rooted(request) },
    };
    if (given.code_verifier !== undefined) host.evidence.assumed("where code_verifier is in the order of a script's requestParams");
    const authLevel = Number(session.properties.AuthLevel ?? 0);
    if (!Number.isInteger(authLevel)) host.missing(`the auth_level of a session whose AuthLevel is ${session.properties.AuthLevel}`);
    const ids = { auditTrackingId: trackingId(), authGrantId: opaque(), jti: opaque() };
    const expiryTime = nowMs + lifetime * 1000;
    let token: Document = { scope: [...code.scopes], expiryTime, nonce: code.nonce ?? null, authLevel, claims: null, act: null, mayAct: null, permissions: null, responseFields: {},
      fields: { aud: client.id } };
    const modification = this.plugin(client, "accessTokenModification");
    this.measured("the access token script runs first, then the claims script, which sees the session properties and attributes the first one set");
    if (modification !== undefined) {
      host.evidence.assumed("accessToken.getNonce(), getAuthLevel() and getAuthTimeSeconds() of this grant are the token's own");
      const result = await host.run(modification, {
        context: "OAUTH2_ACCESS_TOKEN_MODIFICATION", user: code.user, session,
        given: { ...base, accessToken: { clientId: client.id, resourceOwnerId: code.user, grantType: "authorization_code", realm, scope: [...code.scopes], authTimeSeconds: session.authTime,
          fields: { subname: code.user, expires_in: lifetime - 1 }, expiryTime, nonce: code.nonce ?? null, authLevel, tokenId: ids.jti, auditTrackingId: ids.auditTrackingId, authGrantId: ids.authGrantId } },
      });
      if (!result) return this.failure("Error running access token modification plugin");
      if (typeof result.refusal === "string") return this.failure(result.refusal);
      token = result.final as Document;
    }
    const scope = token.scope as string[];
    if (!scope.length) host.missing("an access token whose script left it no scope");
    if (scope.join(" ") !== code.scopes.join(" "))
      host.evidence.assumed("a script's setScope decides the token's scope, the body's, what the claims script sees and whether there is an id token");
    const { expires_in: _shown, subname: _subname, ...fields } = token.fields as Document;
    const exp = Math.floor(Number(token.expiryTime) / 1000);
    const extras = Object.fromEntries(([["act", "act"], ["may_act", "mayAct"], ["permissions", "permissions"], ["claims", "claims"]] as const)
      .filter(([, key]) => token[key] !== null).map(([claim, key]) => [claim, token[key]!]));
    if (Object.keys(extras).length) host.evidence.assumed("setAct, setMayAct, setPermissions and setClaims write claims of those names");
    const nonce = token.nonce as string | null;
    this.measured("the claims of a stateless access token and of an id token; the body's expires_in is one less than the token's");
    const access = jwt({
      sub: code.user, cts: "OAUTH2_STATELESS_GRANT", auth_level: token.authLevel as number, auditTrackingId: ids.auditTrackingId, subname: code.user, iss: this.issuer(request),
      tokenName: "access_token", token_type: "Bearer", authGrantId: ids.authGrantId, ...(nonce === null ? {} : { nonce }), client_id: client.id, nbf: iat,
      grant_type: "authorization_code", scope, auth_time: session.authTime, realm, exp, iat, expires_in: lifetime, jti: ids.jti, ...extras, ...fields,
    });
    const refresh = this.refreshToken(client);
    let idToken: string | undefined;
    if (scope.includes("openid")) {
      const claims = await this.claims(client, { ...base, scopes: [...scope], oidc: { sub: code.user } }, code.user, scope, session);
      if (!claims) return this.failure("Error running OIDC claims plugin");
      idToken = this.idToken(request, client, code, codeText, session, access, iat, claims);
      host.idm.refuseToken(idToken, "idToken");
    } else this.measured("without the openid scope there is no id token, and the claims script does not run");
    this.grants.set(access, { client: client.id, session: code.session, user: code.user, scopes: scope, expires: exp * 1000 });
    host.idm.endUserToken({ user: code.user, realm: host.config.realm, scopes: scope, expired: () => host.now() >= exp * 1000 }, access);
    code.spent = { token: access };
    return { status: 200, body: {
      access_token: access, ...(refresh === undefined ? {} : { refresh_token: refresh }), scope: scope.join(" "), ...(idToken === undefined ? {} : { id_token: idToken }), token_type: "Bearer",
      // A moment has passed since the token was made: 3599 for 3600.
      expires_in: Math.floor((Number(token.expiryTime) - nowMs - 1) / 1000), ...(code.nonce === undefined ? {} : { nonce: code.nonce }), ...(token.responseFields as Document),
    } };
  }

  private idToken(request: OAuthRequest, client: Client, code: Code, codeText: string, session: LiveSession, access: string, iat: number, claims: Document): string {
    const host: OAuthHost = this.host;
    const algorithm = this.value(client, "signEncOAuth2ClientConfig", "idTokenSignedResponseAlg");
    if (algorithm !== undefined && algorithm !== "RS256") host.missing(`idTokenSignedResponseAlg: ${String(algorithm)}`);
    if (this.value(client, "signEncOAuth2ClientConfig", "idTokenEncryptionEnabled") === true) host.missing("an encrypted id token");
    if (this.provider("advancedOIDCConfig.alwaysAddClaimsToToken", client, "alwaysAddClaimsToToken") !== true) host.missing("alwaysAddClaimsToToken false: which claims the id token then has");
    host.evidence.assumed("the acr of an id token is \"0\", as after a journey that left the authentication level at 0");
    return jwt({
      at_hash: halfHash(access), auditTrackingId: trackingId(), iss: this.issuer(request), tokenName: "id_token", ...(code.nonce === undefined ? {} : { nonce: code.nonce }), sid: session.sid,
      aud: client.id, c_hash: halfHash(codeText), acr: "0", "org.forgerock.openidconnect.ops": session.ops, ...(code.state === undefined ? {} : { s_hash: halfHash(code.state) }), azp: client.id,
      auth_time: session.authTime, realm: `/${host.config.realm}`, exp: iat + this.seconds(client, "jwtTokenLifetime", "coreOIDCConfig.jwtTokenLifetime", "coreOpenIDClientConfig"), tokenType: "JWTToken", iat, ...claims,
    });
  }

  /** What the claims script gives the id token, or userinfo, where there is no session; undefined when it threw. */
  private async claims(client: Client, given: Document, user: string, scopes: readonly string[], session: LiveSession | undefined): Promise<Document | undefined> {
    const script = this.plugin(client, "oidcClaims");
    if (script !== undefined) {
      const result = await this.host.run(script, { context: "OIDC_CLAIMS", user, session, given, idToken: session !== undefined });
      if (result?.returned === "none" && !session) this.host.evidence.assumed("userinfo when the claims script returns no values is {}");
      return result && (session ? result.idToken : result.userinfo) as Document;
    }
    const profile = scopes.find((scope) => PROFILE_SCOPES.includes(scope));
    if (profile !== undefined) this.host.missing(`the claims of scope ${profile} without a claims script: configure oidcClaimsScript`);
    return { sub: user, subname: user };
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
    if (!host.live(grant.session)) host.evidence.assumed("userinfo still answers after the session the token came from has ended");
    this.measured("userinfo runs the claims script again, with no session and no request parameters, and sends the values it returns, nulls included");
    const claims = await this.claims(client, {
      realm: `/${host.config.realm}`, scopes: [...grant.scopes], oidc: { sub: grant.user }, client: this.clientSeed(client),
      request: { params: {}, headers: this.headers(request), uri: this.rooted(request) },
    }, grant.user, grant.scopes, undefined);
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

  private refreshToken(client: Client): string | undefined {
    if (!this.texts(client, "advancedOAuth2ClientConfig", "grantTypes").includes("refresh_token")) return undefined;
    if (this.provider("coreOAuth2Config.issueRefreshToken", client, "issueRefreshToken") !== true) return undefined;
    this.host.evidence.assumed("a client with the refresh_token grant gets a refresh token; this one is opaque text, and nothing takes it");
    return opaque();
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
      host.evidence.assumed("a public client exchanges a code with its client_id alone");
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
  /** The form or query, each parameter once. A parameter nothing here reads is a fault: AM may well read it. */
  private parameters(request: OAuthRequest, known: readonly string[], endpoint: string): Record<string, string> {
    const host: OAuthHost = this.host;
    const pairs: [string, string][] = [];
    for (const [key, value] of Object.entries(request.query ?? {})) for (const one of typeof value === "string" ? [value] : value) pairs.push([key, one]);
    if (request.method === "POST") {
      if (pairs.length) host.missing(`OAuth2 ${endpoint} by POST with query parameters`);
      pairs.push(...request.form ? Object.entries(request.form) : [...new URLSearchParams(request.rawBody ?? "")]);
    }
    const out: Record<string, string> = {};
    for (const [key, value] of pairs) {
      if (!known.includes(key)) host.missing(`OAuth2 ${endpoint} parameter: ${key}`);
      if (Object.hasOwn(out, key)) host.missing(`OAuth2 ${endpoint} parameter sent twice: ${key}`);
      if (value === "") {
        if (key !== "scope") host.missing(`OAuth2 ${endpoint} parameter with no value: ${key}`);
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

  private measured(behaviour: string): void { this.host.evidence.measured(behaviour, OAUTH_SOURCE); }
  private redirect(location: string): Reply { return { status: 302, body: null, rawBody: "", headers: { location } }; }
  private refusal(error: string, description: string, status = 400): Reply { return { status, body: { error_description: description, error } }; }
  private failure(description: string): Reply { return this.refusal("server_error", description, 500); }
  private page(request: OAuthRequest, message: string, description?: string): Reply {
    const error = { ...(description === undefined ? {} : { description }), message };
    return { status: 400, body: null, headers: { "content-type": "text/html;charset=UTF-8" }, rawBody:
      `<!DOCTYPE html><html><head><title>OAuth2 Error Page</title></head><body>Loading...<script>pageData = ${JSON.stringify({ realm: `/${this.host.config.realm}`, baseUrl: this.absolute(request, "/am/OAuth2_XUI/"), error })}</script></body></html>` };
  }
}
