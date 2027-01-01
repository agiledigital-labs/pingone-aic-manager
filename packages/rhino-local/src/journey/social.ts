/**
 * The social login nodes: SelectIdPNode, which chooses a provider, and SocialProviderHandlerNodeV2, which
 * sends the user there and on their return runs the provider's transformation, then its own script. What the
 * provider says of the user comes from `JourneyOptions.socialLogins`: its own endpoints are not emulated.
 * Measured 2027-01-01 (docs/api/09-journeys.md, "Social login nodes").
 */
import { createHash, randomBytes } from "node:crypto";
import { socialIdpClassAllowList } from "../bindings/allowlist.ts";
import type { CallbackEffect } from "../case/types.ts";
import { isPlainObject, parseJsonValue } from "../case/util.ts";
import { isDocument, setOwn } from "../idm/document.ts";
import type { IdmEmulator } from "../idm/emulator.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { Document } from "../idm/types.ts";
import type { JobResponse, JsonValue } from "../protocol.ts";
import type { JourneyConfig } from "./config.ts";
import type { HostCalls } from "./host-calls.ts";
import type { ScriptRunner } from "./script-runner.ts";
import { lookupIdentities } from "./shared.ts";
import type { AuthenticateRequest, NodeDocument } from "./types.ts";

const SOURCE = "docs/api/09-journeys.md (Social login nodes, 2027-01-01)";
export const SELECT_IDP = "SelectIdPNode";
export const SOCIAL_HANDLER = "SocialProviderHandlerNodeV2";
const INTERRUPTED = "SOCIAL_AUTH_INTERRUPTED";
export const SOCIAL_OUTCOMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [SELECT_IDP]: ["socialAuthentication", "localAuthentication"],
  [SOCIAL_HANDLER]: ["ACCOUNT_EXISTS", "NO_ACCOUNT", INTERRUPTED],
});

/** What a provider says of the user who signs in there. */
export type SocialLogin = {
  /** The body of its userinfo endpoint; for a provider without one `claims` is used. */
  readonly profile: Readonly<Record<string, JsonValue>>;
  /** The claims of an OpenID Connect provider's ID token, which the journey keeps as `claims_set`; `profile` when left out. */
  readonly claims?: Readonly<Record<string, JsonValue>>;
  readonly accessToken?: string;
  readonly idToken?: string;
};
/** Why `value` is not a login, or undefined when it is. */
function loginProblem(value: unknown): string | undefined {
  if (!isDocument(value)) return " must be an object with a profile";
  for (const [key, field] of Object.entries(value)) {
    const document = key === "profile" || key === "claims";
    if (!document && key !== "accessToken" && key !== "idToken") return `.${key} unknown field`;
    if (document ? !isDocument(field) : typeof field !== "string") return `.${key} must be ${document ? "an object" : "a string"}`;
  }
  return Object.hasOwn(value, "profile") ? undefined : ".profile must be an object";
}
export function socialLogins(given: Readonly<Record<string, SocialLogin>> = {}): Readonly<Record<string, SocialLogin>> {
  if (!isPlainObject(given)) throw new TypeError("socialLogins must be an object of logins by provider name");
  for (const [name, login] of Object.entries(given)) {
    const problem = loginProblem(login);
    if (problem) throw new TypeError(`socialLogins[${JSON.stringify(name)}]${problem}`);
  }
  return Object.freeze(parseJsonValue(given, "socialLogins") as Record<string, SocialLogin>);
}

/** The journey's state as a node finds it and leaves it. */
export type SocialState = { shared: Document; transient: Document };
/**
 * Where a visit of the handler stands: the user is at the provider; is back and took NO_ACCOUNT in this
 * request, as the `provider` named; or is back in any other way, after which a visit was not measured.
 */
export type SocialVisit = { node: string; phase: "sent" | "past" } | { node: string; phase: "done"; provider: string };
export type SocialResult = {
  outcome: string | null;
  callbacks: CallbackEffect[];
  visit?: SocialVisit;
  /** The login fails, with the script that threw when one did. */
  failed?: { scriptName: string; response: JobResponse } | true;
};
type Hook = { returned: "profile" | "none"; profile: Document | null; map: boolean };
export type SocialNodesOptions = {
  config: JourneyConfig;
  idm: IdmEmulator;
  scripts: ScriptRunner;
  evidence: Evidence;
  missing: (name: string, hint?: string) => never;
  calls: HostCalls;
  logins: Readonly<Record<string, SocialLogin>>;
  now: () => number;
  /** Reads ESV placeholders in a provider's configuration. */
  resolve: (config: NodeDocument) => NodeDocument;
};
/** One visit to the handler. */
export type HandlerVisit = {
  id: string;
  config: NodeDocument;
  state: SocialState;
  visit: SocialVisit | undefined;
  request: AuthenticateRequest;
  /** The collection the journey's users are in. */
  resource: string;
  tree: string;
  inner: boolean;
  logs: (response: JobResponse, scriptId: string, scriptName: string) => void;
};
const FAILED: { outcome: null; callbacks: CallbackEffect[] } = { outcome: null, callbacks: [] };
const token = (bytes: number) => randomBytes(bytes).toString("base64url");
const query = (request: AuthenticateRequest, name: string): string | undefined => {
  const value = Object.hasOwn(request.query, name) ? request.query[name] : undefined;
  return typeof value === "string" ? value : value?.[0];
};
/** Whether a request carries what a provider sends back: a browser's has the authId without callbacks. */
export const answersRedirect = (request: AuthenticateRequest): boolean =>
  query(request, "code") !== undefined || query(request, "error") !== undefined;

export class SocialNodes {
  private readonly o: SocialNodesOptions;
  constructor(options: SocialNodesOptions) {
    this.o = options;
  }
  private measured(name: string): void {
    this.o.evidence.measured(name, SOURCE);
  }
  private providers(): Readonly<Record<string, NodeDocument>> {
    return (
      this.o.config.socialProviders ??
      this.o.missing("the realm's social identity providers", "; give them in JourneyConfig's socialProviders, or declare what the node does in JourneyOptions.declaredOutcomes")
    );
  }
  /** The enabled provider of this name; undefined when the realm has none. */
  private provider(name: string): NodeDocument | undefined {
    const providers = this.providers();
    const provider = Object.hasOwn(providers, name) ? this.o.resolve(providers[name]!) : undefined;
    return provider?.enabled === false ? undefined : provider;
  }
  private text(provider: NodeDocument, name: string, field: string): string {
    const value = provider[field];
    if (typeof value !== "string" || !value) this.o.missing(`social provider ${name} without ${field}`);
    return value;
  }

  select(config: NodeDocument, { shared }: SocialState, submitted: readonly CallbackEffect[]): SocialResult {
    const { includeLocalAuthentication: local = true, filteredProviders: filter = [], offerOnlyExisting } = config;
    if (offerOnlyExisting) this.o.missing(`${SELECT_IDP} offerOnlyExisting`);
    if (!Array.isArray(filter)) this.o.missing(`${SELECT_IDP} filteredProviders configuration`);
    const names = (filter.length ? filter.map(String) : Object.keys(this.providers())).filter((name) => this.provider(name));
    const answer = submitted.find((callback) => callback.type === "SelectIdPCallback")?.value;
    if (answer === undefined && names.length + (local ? 1 : 0) < 2) {
      this.measured("a Select Identity Provider node with one choice takes it without asking, and with none fails the login; a disabled or unknown provider in its filter is no choice");
      if (!names.length && !local) return { ...FAILED, failed: true };
      shared.selectedIdp = names[0] ?? "localAuthentication";
      return { outcome: names.length ? "socialAuthentication" : "localAuthentication", callbacks: [] };
    }
    if (answer === undefined || answer === "") {
      this.measured("a Select Identity Provider node with a choice sends one SelectIdPCallback, local authentication last, and asks again after a blank answer");
      if (names.length > 1) this.o.evidence.assumed("a SelectIdPCallback lists the providers in the order of the node's filter or of the configuration; the tenant's order was not understood");
      const providers: JsonValue[] = names.map((name) => ({ provider: name, uiConfig: (this.provider(name)!.uiConfig ?? {}) as JsonValue }));
      if (local) providers.push({ provider: "localAuthentication" });
      return { outcome: null, callbacks: [{ type: "SelectIdPCallback", providers, value: "" }] };
    }
    this.measured("the answer to a SelectIdPCallback is a provider's name, kept as selectedIdp, or localAuthentication, which is not kept; any other fails the login");
    if (local && answer === "localAuthentication") return { outcome: "localAuthentication", callbacks: [] };
    if (typeof answer !== "string" || !names.includes(answer)) return { ...FAILED, failed: true };
    shared.selectedIdp = answer;
    return { outcome: "socialAuthentication", callbacks: [] };
  }

  async handle(at: HandlerVisit): Promise<SocialResult> {
    const { id, config, state, visit, request } = at;
    for (const [key, only] of [["clientType", "BROWSER"], ["usernameAttribute", "userName"], ["subjectAttribute", "iplanet-am-user-alias-list"]] as const)
      if (config[key] !== undefined && config[key] !== only) this.o.missing(`${SOCIAL_HANDLER} ${key}: ${String(config[key])}`);
    if (at.inner) this.o.evidence.assumed("a social login in an inner tree runs as in an outer one");
    if (visit?.phase === "sent" && visit.node === id) {
      if (query(request, "error") !== undefined || query(request, "code") === undefined) {
        this.measured(`a provider that answers with an error, or without a code, takes ${INTERRUPTED} and runs neither script; the next visit sends the user again`);
        return { outcome: INTERRUPTED, callbacks: [] };
      }
      return this.returned(at);
    }
    if (visit && visit.phase !== "sent") {
      if (visit.node !== id) this.o.missing("a second social login in one journey, at another node");
      if (visit.phase !== "done" || visit.provider !== state.shared.selectedIdp || ["selectedIdp", "expectProfileInformation"].some((key) => Object.hasOwn(state.transient, key)))
        this.o.missing("a second social login in one journey, other than one visit straight after NO_ACCOUNT with the same selectedIdp");
      this.measured(`a second visit in the request that took NO_ACCOUNT takes ${INTERRUPTED} at once`);
      delete state.shared.expectProfileInformation;
      return { outcome: INTERRUPTED, callbacks: [], visit: { node: id, phase: "past" } };
    }
    return this.send(id, state);
  }

  /** Sends the user to the provider. */
  private send(id: string, { shared }: SocialState): SocialResult {
    const name = shared.selectedIdp;
    this.providers(); // The fault a journey without them should see first.
    if (typeof name !== "string") this.o.missing("a social login with no selectedIdp in state");
    const provider = this.provider(name);
    if (!provider) {
      this.measured("a selectedIdp that names no enabled provider fails the login");
      return { ...FAILED, failed: true };
    }
    const type = isDocument(provider._type) ? String(provider._type._id) : "";
    if (type !== "oidcConfig" && type !== "oauth2Config")
      this.o.evidence.assumed(`a social provider of type ${type || "(not given)"} is redirected to as the generic OAuth2 and OpenID Connect types are`);
    if (provider.responseMode !== undefined && provider.responseMode !== "DEFAULT") this.o.missing(`social provider responseMode: ${String(provider.responseMode)}`);
    for (const key of ["acrValues", "claims"])
      if (Array.isArray(provider[key]) ? (provider[key] as unknown[]).length : provider[key]) this.o.missing(`social provider ${key}`);
    if (provider.jwtRequestParameterOption !== undefined && provider.jwtRequestParameterOption !== "NONE")
      this.o.missing(`social provider jwtRequestParameterOption: ${String(provider.jwtRequestParameterOption)}`);
    const pkce = provider.pkceMethod ?? "S256";
    if (pkce !== "S256" && pkce !== "NONE") this.o.missing(`social provider pkceMethod: ${String(pkce)}`);
    const endpoint = this.text(provider, name, "authorizationEndpoint");
    if (endpoint.includes("?")) this.o.missing("social provider authorizationEndpoint with a query");
    const scopes = provider.scopes ?? [];
    if (!Array.isArray(scopes)) this.o.missing("social provider scopes configuration");
    const verifier = token(32), state = token(24), oidc = isOidc(provider), nonce = token(24);
    const scope = scopes.join(typeof provider.scopeDelimiter === "string" ? provider.scopeDelimiter : " ");
    if (!/^[\w. -]*$/.test(scope)) this.o.evidence.assumed("a scope's characters are percent-encoded in the redirect; only a space was measured");
    const redirectUrl = `${endpoint}?${[
      ...(oidc ? [`nonce=${nonce}`] : []),
      "response_type=code",
      `client_id=${this.text(provider, name, "clientId")}`,
      `redirect_uri=${this.text(provider, name, "redirectURI")}`,
      `scope=${encodeURIComponent(scope)}`,
      ...(pkce === "NONE" ? [] : [`code_challenge=${createHash("sha256").update(verifier).digest("base64url")}`, "code_challenge_method=S256"]),
      `state=${state}`,
    ].join("&")}`;
    this.measured("a social login starts with one RedirectCallback to the provider's authorizationEndpoint, a tracking cookie asked for; the state and PKCE verifier it used are in shared state");
    if (!oidc && Object.hasOwn(shared, "nonce")) this.o.evidence.assumed("the nonce of an abandoned OpenID Connect login stays in shared state when an OAuth 2.0 provider is tried next");
    Object.assign(shared, { provider: name, state, code_verifier: verifier, ...(oidc ? { nonce } : {}), data: null, landingPage: null });
    return { outcome: null, callbacks: [{ type: "RedirectCallback", redirectUrl, redirectMethod: "GET", trackingCookie: true }], visit: { node: id, phase: "sent" } };
  }

  /** The user is back with a code. */
  private async returned(at: HandlerVisit): Promise<SocialResult> {
    const { id, config, state, request, resource } = at;
    const name = state.shared.selectedIdp;
    if (typeof name !== "string" || name !== state.shared.provider) this.o.missing("a selectedIdp changed while the user was at the provider");
    if (query(request, "state") !== state.shared.state) {
      this.measured("a code whose state is missing or not the one sent fails the login");
      return { ...FAILED, failed: true };
    }
    const provider = this.provider(name) ?? this.o.missing(`social provider: ${name}`);
    const login = Object.hasOwn(this.o.logins, name) ? this.o.logins[name]! : this.o.missing(`what the provider ${name} says of the user`, "; give it in JourneyOptions.socialLogins");
    this.o.evidence.assumed("the provider accepts any code and its tokens are the case's or random text; its own endpoints are not emulated");
    const oidc = isOidc(provider);
    if (!provider.userInfoEndpoint && !oidc) this.o.missing(`social provider ${name} without userInfoEndpoint`);
    if (oidc && !login.claims && provider.userInfoEndpoint) this.o.evidence.assumed("claims_set holds the profile, the case giving no claims for the ID token");
    // Measured: a provider without a userinfo endpoint has its ID token's claims as the profile.
    const claims = (login.claims ?? login.profile) as Document, profile = provider.userInfoEndpoint ? (login.profile as Document) : claims;
    const accessToken = login.accessToken ?? token(48);
    const scopes = Array.isArray(provider.scopes) ? provider.scopes : [];
    Object.assign(state.shared, {
      access_token: accessToken,
      ...(login.idToken !== undefined || oidc || scopes.includes("openid") ? { id_token: login.idToken ?? token(48) } : {}),
      scope: scopes.join(" "), token_type: "Bearer", expires_in: 3599, expireTime: this.o.now() + 3_599_000,
      expectProfileInformation: true,
    });
    if (oidc) state.shared.claims_set = structuredClone(claims);
    const transformed = await this.hook(at, "transform", provider.transform, { selectedIdp: name, rawProfile: profile });
    if ("failed" in transformed) return transformed;
    for (const [key, was] of [["selectedIdp", name], ["expectProfileInformation", true]] as const)
      if (state.shared[key] !== was || Object.hasOwn(state.transient, key)) this.o.missing(`a social login whose transform writes ${key} to state`);
    const key = this.text(provider, name, "authenticationIdKey");
    const subject = Object.hasOwn(profile, key) ? profile[key] : null;
    if (subject === null || subject === undefined) {
      this.measured("a profile without the provider's authenticationIdKey fails the login");
      return { ...FAILED, failed: true };
    }
    const handled = await this.hook(at, "handler", config.script, {
      selectedIdp: name, normalizedProfile: transformed.profile, normalizedProfileType: transformed.map ? "map" : "object",
    });
    if ("failed" in handled) return handled;
    this.measured("the handler's map becomes transient objectAttributes with the account's alias, `<provider>-<subject>`, added to aliasList, and its userName the journey's username");
    const { userName, aliasList = [], ...attributes } = handled.profile as Document & { aliasList?: JsonValue[] };
    const alias = `${name}-${this.subject(subject)}`;
    if (aliasList.includes(alias)) this.o.missing("a handler script whose aliasList already holds the account's alias");
    setOwn(attributes, "aliasList", [...aliasList, alias]);
    if (typeof userName === "string") state.shared.username = userName;
    const found = await lookupIdentities(this.o.idm, this.o.evidence, (what) => this.o.missing(what), { resource, attribute: "/aliasList", value: alias, journey: true });
    if (found.length > 1) this.o.missing("a social login that several accounts are linked to");
    const account = found[0];
    if (account) {
      if (typeof account.userName !== "string") this.o.missing("a linked account without a userName");
      state.shared.username = account.userName;
    }
    this.measured("a user whose aliasList holds the alias takes ACCOUNT_EXISTS and is the journey's username whatever the script returned; a user of the same name alone does not");
    this.o.evidence.assumed("socialOAuthData holds what the journey's shared state does, objectAttributes and expectProfileInformation left out; AM's has one key more that was not read");
    const { objectAttributes: earlier, expectProfileInformation: _expected, ...kept } = state.shared;
    if (earlier !== undefined && !isDocument(earlier)) this.o.missing("shared objectAttributes that is not a map");
    state.shared.objectAttributes = { ...earlier, userName: state.shared.username ?? null };
    state.transient.objectAttributes = attributes;
    state.transient.socialOAuthData = { [name]: structuredClone(kept) };
    if (config.storeTokens === true) state.transient.access_token = accessToken;
    return { outcome: account ? "ACCOUNT_EXISTS" : "NO_ACCOUNT", callbacks: [], visit: account ? { node: id, phase: "past" } : { node: id, phase: "done", provider: name } };
  }
  /** A subject as an alias names it: AM holds a profile's number as a double. */
  private subject(value: JsonValue): string {
    if (typeof value === "string") return value;
    // From ten million a double prints in scientific form, which was not read.
    if (typeof value !== "number" || !Number.isInteger(value) || Math.abs(value) >= 1e7) this.o.missing(`a social profile's subject: ${JSON.stringify(value)}`);
    this.measured("a whole number as the subject is written as a double, `7.0`");
    return `${value}.0`;
  }

  /** Runs one of the two scripts: what it returned, or the failed login. */
  private async hook(at: HandlerVisit, hook: "transform" | "handler", id: unknown, given: Document): Promise<{ profile: Document; map: boolean } | (SocialResult & { failed: NonNullable<SocialResult["failed"]> })> {
    const context = hook === "transform" ? "SOCIAL_IDP_PROFILE_TRANSFORMATION" : "SOCIAL_PROVIDER_HANDLER_NODE";
    const script = (typeof id === "string" && this.o.config.script(id)) || this.o.missing(`script configuration: ${String(id)}`);
    const scriptId = String(id), scriptName = script.name ?? scriptId;
    if (script.context !== undefined && script.context !== context && script.context !== `${context}_NEXT_GEN`)
      this.o.missing(`a social login's ${hook} running a script whose context is ${script.context}`);
    if (script.evaluatorVersion !== "2.0")
      this.o.missing(`legacy ${context} script ${scriptName}: only next-gen scripts (evaluatorVersion 2.0) run here, so migrate it`);
    const { state, request } = at;
    const response = await this.o.scripts.run({
      id: scriptId, name: scriptName, source: this.o.scripts.source(script), uncompiled: `${context} script compilation failure`,
      job: { configHarvest: "__rhinoLocalJourneySocialHook", classAllowList: socialIdpClassAllowList() },
      state: {
        shared: state.shared, transient: state.transient, callbacks: [], tree: at.tree, inner: at.inner, mustRun: false,
        identityResource: at.resource,
        ...(request.headers ? { headers: { ...request.headers } } : {}),
        // Measured: the script sees the query without the code and the state, and with the rest.
        parameters: Object.fromEntries(Object.entries(request.query).filter(([key]) => key !== "code" && key !== "state")
          .map(([key, value]) => [key, typeof value === "string" ? [value] : [...value]])),
        social: { context, given },
      },
      onCall: (call) => this.o.calls.answer(call),
    });
    at.logs(response, scriptId, scriptName);
    if (response.outcome !== "ok") {
      this.measured("a social login's script that throws fails the login with 401");
      return { ...FAILED, failed: { scriptName, response } };
    }
    if (typeof response.value !== "string") this.o.missing("social script harvest serialization");
    const { effects, config } = JSON.parse(response.value) as { effects: Record<"sharedState" | "transientState", { final: Document }>; config: Hook };
    this.measured("what a social login's script puts in state reaches the nodes after it, not the other script");
    state.shared = effects.sharedState.final;
    state.transient = effects.transientState.final;
    if (!config.profile) {
      this.measured("a social login's script must return a map, the handler's one AM can store; anything else fails the login with 401");
      return { ...FAILED, failed: true };
    }
    return { profile: config.profile, map: config.map };
  }
}
/** By its type; one of another type by a setting only the OpenID Connect types have, which `send` says is assumed. */
const isOidc = (provider: NodeDocument): boolean => {
  const type = isDocument(provider._type) ? provider._type._id : undefined;
  return type === "oidcConfig" || type !== "oauth2Config" && Object.hasOwn(provider, "enableNativeNonce");
};
