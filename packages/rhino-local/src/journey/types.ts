/** Tenant-shaped config and authenticate REST contracts. No test framework dependencies. */
import type { JsonValue } from "../protocol.ts";
import type { RestResult } from "../idm/types.ts";
import type { CustomNodeType } from "./extra-nodes.ts";
export type TreeNode = {
  readonly nodeType: string;
  readonly displayName?: string;
  readonly connections: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
};
export type TreeDocument = {
  readonly entryNodeId: string;
  readonly nodes: Readonly<Record<string, TreeNode>>;
  readonly innerTreeOnly?: boolean;
  readonly identityResource?: string;
  readonly [key: string]: unknown;
};
export type NodeDocument = {
  readonly script?: string;
  readonly outcomes?: readonly string[];
  readonly [key: string]: unknown;
};
export type ScriptDocument = {
  readonly script: string;
  readonly evaluatorVersion: string;
  readonly name?: string;
  readonly language?: string;
  readonly context?: string;
  readonly [key: string]: unknown;
};
export type JourneyConfigInput = {
  readonly realm: string;
  readonly trees: Readonly<Record<string, TreeDocument>>;
  /** Node REST documents, indexed by their type then id. */
  readonly nodes: Readonly<Record<string, Readonly<Record<string, NodeDocument>>>>;
  /** Script REST documents: script is base64 encoded, as on the tenant. */
  readonly scripts: Readonly<Record<string, ScriptDocument>>;
  /**
   * Node-designer node types, by the `nodeType` a tree node carries ("designer-<serviceName>"), each as
   * the tenant stores it.
   */
  readonly customNodeTypes?: Readonly<Record<string, CustomNodeType>>;
  /** The realm's OAuth2 clients by client id, each as the tenant stores it (`realm-config/agents/OAuth2Client/<id>`). */
  readonly oauthClients?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The realm's OAuth2 provider (`realm-config/services/oauth-oidc`), whose `pluginsConfig` names the scripts an exchange runs. */
  readonly oauthProvider?: Readonly<Record<string, unknown>>;
  /** The realm's social identity providers by name, each as the tenant stores it (`realm-config/services/SocialIdentityProviders/<type>/<name>`). */
  readonly socialProviders?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
};
/**
 * A request to the realm's `/oauth2/…/authorize`, `/access_token` or `/userinfo`, by either path AM takes
 * (`/am/oauth2/alpha/…` or `/am/oauth2/realms/root/realms/alpha/…`). A POST carries its parameters in `form`,
 * or form-encoded in `rawBody`; a GET in `query`.
 */
export type OAuthRequest = {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly query?: Readonly<Record<string, string | readonly string[]>>;
  readonly form?: Readonly<Record<string, string>>;
  readonly rawBody?: string;
  readonly headers?: Readonly<Record<string, string[]>>;
  /** `authorize` takes the journey's `tokenId` from the cookie `JourneyOptions.cookieName` names. */
  readonly cookies?: Readonly<Record<string, string>>;
  /** The URL as the caller sent it, whose host the tokens' `iss` names, ahead of `JourneyOptions.origin`. */
  readonly url?: string;
};
export type AuthenticateRequest = {
  readonly method: "POST";
  readonly path: string;
  readonly query: {
    readonly authIndexType: string;
    readonly authIndexValue: string;
    readonly [key: string]: string | readonly string[];
  };
  readonly body?: JsonValue;
  /** Raw transport input; parsing stays inside the audited request scope. */
  readonly rawBody?: string;
  readonly headers?: Readonly<Record<string, string[]>>;
  readonly cookies?: Readonly<Record<string, string>>;
  /**
   * The log records read these four, and `url` has one more reader. `url` is the URL as the
   * caller sent it: `http.request.path` carries it, and its host is the persistent cookie's
   * `Domain`, ahead of `JourneyOptions.origin` (`journeyHttp` passes it without the query).
   * `transactionId` stands for the `x-forgerock-transactionid` header; this field wins over the
   * header.
   */
  readonly url?: string;
  readonly clientIp?: string;
  readonly userAgent?: string;
  readonly transactionId?: string;
};
/** A cookie the authenticate response sets, beside the session cookie. An absent attribute is not sent. */
export type SetCookie = {
  readonly name: string;
  /** As the header has it: an empty value is `""`, two quotes. */
  readonly value: string;
  /** HTTP date, as the tenant's `Expires` attribute. */
  readonly expires?: string;
  /** Seconds, beside `expires`. */
  readonly maxAge?: number;
  readonly path?: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: "lax" | "strict" | "none";
  /**
   * A custom cookie's own. For the persistent cookie, the tenant's host, which the engine sets (doc 25
   * measured "the tenant Domain"): the host of the request `url`, else of `JourneyOptions.origin`.
   */
  readonly domain?: string;
};
/** What a node asks of the session AM creates on success. */
export type SessionDelta = {
  properties?: Record<string, string>;
  /** Minutes. */
  maxIdleTime?: number;
  maxSessionTime?: number;
  cookie?: SetCookie;
};
/** The Terms and Conditions the realm serves; a tenant setting, not node configuration. */
export type TermsAndConditions = {
  readonly version: string;
  readonly terms: string;
  readonly createDate: string;
};
export type AuthenticateResult = RestResult & {
  /** Response headers of an OAuth2 endpoint, by lower-case name: `location`, or a page's `content-type`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Set only on a successful journey that asked for session effects. */
  readonly session?: {
    readonly properties: Readonly<Record<string, string>>;
    readonly maxIdleTime?: number;
    readonly maxSessionTime?: number;
  };
  readonly cookies?: readonly SetCookie[];
};
/**
 * What AIC would put on the wire for the request, beside the parsed `options`
 * (docs/api/12): `bodyText` renders every JS number as a Java double (`1` is
 * `1.0`) and `undefined` as `null`, and is `""` when `options` has no `body`.
 * That was measured for object bodies sent as `Content-Type: application/json`
 * with plain-ASCII strings; anything else is labelled assumed, and `form` is
 * missing.
 */
export type HttpWire = {
  readonly bodyText: string;
  /**
   * Set when AIC chooses the Content-Type itself: a `form` request goes out as
   * `application/x-www-form-urlencoded` whatever header the script set (docs/api/12 §6), and
   * `bodyText` is then the encoded pairs.
   */
  readonly contentType?: string;
};
/**
 * A request that never connects, as the tenant reports it (docs/api/25, "httpClient connection
 * failures", 2026-11-25): `send` returns and `get()` throws a JavaException. Three causes were
 * measured, each with its own message:
 * - `refused`: the host answered with a reset (`Connection refused (connect failed)`);
 * - `unknown-host`: the name does not resolve (`<host>: Name or service not known`; the host is the
 *   URL's);
 * - `connect-timeout`: nothing answered (`Timeout connecting to [/<address>:<port>]`; the resolved
 *   address and port are the mock's to say, because the tenant names the address, not the host).
 */
export type HttpFailure =
  | { readonly kind: "refused" }
  | { readonly kind: "unknown-host" }
  | { readonly kind: "connect-timeout"; readonly address: string; readonly port: number };
export type HttpMockResponse =
  | { status: number; body?: JsonValue; headers?: Record<string, string> }
  | { failure: HttpFailure };
export type HttpMock = (
  url: string,
  options: { [key: string]: JsonValue },
  wire: HttpWire,
) => Promise<HttpMockResponse> | HttpMockResponse;

/**
 * The realm password policy a Validated Password node with `validateInput: true` evaluates. The
 * tenant reads it from IDM, which the emulator does not; the shapes below are what the tenant
 * reported for its own policy (docs/api/25, "Validated password", 2026-11-25).
 */
export type PasswordPolicy = {
  /** `LENGTH_BASED` min-password-length. */
  readonly minLength?: number;
  /** `CHARACTER_SET` character-sets, each `"0:<characters>"`: satisfied by one character of the set. */
  readonly characterSets?: readonly string[];
  /** `CHARACTER_SET` min-character-sets. */
  readonly minCharacterSets?: number;
};

/**
 * The IDM policy of one managed attribute, which an Attribute Collector with `validateInputs: true`
 * evaluates. Like {@link PasswordPolicy} it is supplied by the caller because the tenant reads it
 * from IDM (docs/api/25, "Attribute Collector validateInputs", 2026-11-25).
 */
export type AttributePolicy = {
  /** The callback's `policies` output, verbatim as the tenant reported it for the attribute. */
  readonly policies: Readonly<Record<string, unknown>>;
  /**
   * The requirements checked: `REQUIRED` (an empty answer) and `VALID_EMAIL_ADDRESS_FORMAT`. Any
   * other requirement is not modelled, so naming one is refused rather than ignored.
   */
  readonly requirements: readonly ("REQUIRED" | "VALID_EMAIL_ADDRESS_FORMAT")[];
};
