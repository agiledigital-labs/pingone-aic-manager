# 05 — OAuth2 / OIDC

Implemented in: `src/oauth/`

## Purpose

Manage OAuth2 clients (also called "agents" in AM-speak) and the realm-wide
OAuth2/OIDC provider service. Feature 3 of pingone-aic-manager ("manage OIDC and
SAML config") is partly built on this API.

## Authentication

Service-account bearer. Scope: `fr:am:*`.

## Endpoints

Replace `{realm-path}` with `/realms/root/realms/alpha` (or `bravo`). Always
send `Accept-API-Version: protocol=2.1,resource=1.0`.

### OAuth2 clients (per-agent)

| Op       | Method   | Path                                                                      | Notes                                                                                                                               |
| -------- | -------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| List     | `GET`    | `/am/json{realm-path}/realm-config/agents/OAuth2Client?_queryFilter=true` | Use `_fields=_id` for id-only lists; pass a large `_pageSize` and follow non-empty `pagedResultsCookie` with `_pagedResultsCookie`. |
| Read     | `GET`    | `/am/json{realm-path}/realm-config/agents/OAuth2Client/{id}`              | `id` is the client_id string.                                                                                                       |
| Template | `POST`   | `/am/json{realm-path}/realm-config/agents/OAuth2Client?_action=template`  | Body `{}`. Returns all tenant-default client fields in six config groups.                                                           |
| Schema   | `POST`   | `/am/json{realm-path}/realm-config/agents/OAuth2Client?_action=schema`    | Body `{}`. Live enum choices are under field `enum` or array-field `items.enum`.                                                    |
| Upsert   | `PUT`    | `/am/json{realm-path}/realm-config/agents/OAuth2Client/{id}`              | See "Update quirks" below.                                                                                                          |
| Delete   | `DELETE` | `/am/json{realm-path}/realm-config/agents/OAuth2Client/{id}`              |                                                                                                                                     |

The 2026-08-06 template has 115 fields across six groups:
`overrideOAuth2ClientConfig` (34), `advancedOAuth2ClientConfig` (28),
`signEncOAuth2ClientConfig` (29), `coreOAuth2ClientConfig` (14),
`coreOpenIDClientConfig` (9), and `coreUmaClientConfig` (1). The three
`coreOAuth2ClientConfig` lifetime fields are `accessTokenLifetime`,
`refreshTokenLifetime`, and `authorizationCodeLifetime`.

### OAuth2 / OIDC provider service (realm-wide)

| Op     | Method | Path                                                                   | Notes                        |
| ------ | ------ | ---------------------------------------------------------------------- | ---------------------------- |
| Read   | `GET`  | `/am/json{realm-path}/realm-config/services/oauth-oidc`                | Full provider config.        |
| Create | `POST` | `/am/json{realm-path}/realm-config/services/oauth-oidc?_action=create` | Only if not yet provisioned. |
| Update | `PUT`  | `/am/json{realm-path}/realm-config/services/oauth-oidc`                | Full body.                   |

### Other agent types (same endpoint shape, different `{agentType}`)

`/am/json{realm-path}/realm-config/agents/{agentType}/...` where `{agentType}` ∈

- `OAuth2Client` (most common)
- `WebAgent`, `J2EEAgent`, `IdentityGatewayAgent`, `RemoteConsentAgent`
- `SoftwarePublisher`, `TrustedJwtIssuer`, `OAuth2ClientNG`

## Object shape (real OAuth2 client from sandbox, abbreviated)

```json
{
  "_id": "myapp-client",
  "_rev": "1364633644",
  "overrideOAuth2ClientConfig": {/* per-client OAuth2 overrides */},
  "advancedOAuth2ClientConfig": {
    "subjectType": "Public",
    "responseTypes": ["token"],
    "tokenEndpointAuthMethod": "client_secret_post",
    "grantTypes": ["client_credentials"],
    "isConsentImplied": true
    /* ... many more fields */
  },
  "coreOAuth2ClientConfig": {
    "clientName": [],
    "clientType": "Confidential",
    "scopes": [/* ... */],
    "userpassword": null,
    "userpassword-encrypted": "AQIC..."
  },
  "signEncOAuth2ClientConfig": {/* signing & encryption keys */},
  "coreOpenIDClientConfig": {/* OIDC-specific */},
  "coreUmaClientConfig": {/* UMA */},
  "_type": {
    "_id": "OAuth2Client",
    "name": "OAuth2 Clients",
    "collection": true
  }
}
```

- **Has `_rev`** — treat it as opaque metadata. OAuth2 client writes use plain
  `PUT` without `If-Match`; conflict detection is by local content snapshot.
- Many fields are wrapped in `{"inherited": true|false, "value": …}` to indicate
  override of provider defaults.

### Create defaults

`aic oauth create` writes `advancedOAuth2ClientConfig.tokenEndpointAuthMethod`
explicitly as `client_secret_post`; it does not inherit the value from the live
template, which defaults to `client_secret_basic`. The explicit value is chosen
to match `aic auth`'s default so the two commands agree without a flag — not
because AM requires the two to match (it was observed accepting either; see
[17](17-jwt-bearer-user-tokens.md)). `--token-endpoint-auth-method <value>`
overrides the create default and is checked against the live schema when that
field exposes an enum. A `--from` seed that supplies the field wins over the
create default; an explicit flag still overrides the seed, consistently with the
other create flags.

## OIDC provider service shape (real, from sandbox)

```json
{
  "_id": "",
  "_rev": "-129686093",
  "advancedOIDCConfig": {/* JWE algorithms, supported claims, etc. */},
  "coreOIDCConfig": {/* base OIDC */},
  "advancedOAuth2Config": {
    /* token signing, refresh policy, grant types allowed */
  },
  "coreOAuth2Config": {/* access token lifetime */},
  "clientDynamicRegistrationConfig": {/* DCR */},
  "consent": {/* consent screen */},
  "cibaConfig": {/* CIBA */},
  "deviceCodeConfig": {/* device code grant */},
  "pluginsConfig": {/* scope plugins, etc. */},
  "aiAgentsConfig": {/* aiAgentsEnabled, aiAgentsIdentityObjectMapping */}
}
```

`_type` is present at the top level alongside `_id` and `_rev`.
`aiAgentsConfig` is **not** in older captures of this document — AIC added it —
so treat this group list as open and degrade gracefully on an unknown group
rather than rejecting the document.

`grantTypes` and `tokenExchangeClasses` both live under `advancedOAuth2Config`,
NOT `coreOAuth2Config`. The comments above previously said otherwise; see the
2026-09-08 entry under [Verified against](#verified-against).

## Per-client script overrides (verified 2026-07-29)

A client can override the realm's OAuth2 plugin scripts, which is how you test a
script against one client without touching realm-wide behaviour. Everything
lives in `overrideOAuth2ClientConfig`, and **`providerOverridesEnabled: true` is
required** or the whole block is ignored:

| Field                                         | Companion `…PluginType`                   | Context of the script it points at                   |
| --------------------------------------------- | ----------------------------------------- | ---------------------------------------------------- |
| `accessTokenModificationScript`               | `accessTokenModificationPluginType`       | `OAUTH2_ACCESS_TOKEN_MODIFICATION[_NEXT_GEN]`        |
| `validateScopeScript`                         | `validateScopePluginType`                 | `OAUTH2_VALIDATE_SCOPE[_NEXT_GEN]`                   |
| `evaluateScopeScript`                         | `evaluateScopePluginType`                 | `OAUTH2_EVALUATE_SCOPE[_NEXT_GEN]`                   |
| `authorizeEndpointDataProviderScript`         | `authorizeEndpointDataProviderPluginType` | `OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER[_NEXT_GEN]` |
| `oidcClaimsScript`                            | `oidcClaimsPluginType`                    | `OIDC_CLAIMS[_NEXT_GEN]`                             |
| `accessTokenMayActScript`, `oidcMayActScript` | none                                      | `OAUTH2_MAY_ACT[_NEXT_GEN]`                          |

- The `…PluginType` must be flipped from `PROVIDER` (inherit) to `SCRIPTED`, or
  the script id is ignored. The may-act fields have no plugin-type companion —
  setting the id is enough.
- `"[Empty]"` is the sentinel for "not set" — that's a literal string, not
  `null`.
- Set `statelessTokensEnabled: true` on the override block if you want to read
  the effect straight out of the access-token JWT.
- **The override block is all-or-nothing, and that has teeth (2026-08-25).**
  Flipping `providerOverridesEnabled` to `true` stops the client inheriting the
  realm for _every_ field in the block, not just the ones you set — so all the
  block's own defaults take effect at once. Two bite immediately:
  `statelessTokensEnabled` defaults to **`false`**, silently turning a client
  that was issuing stateless JWTs into one issuing opaque tokens; and
  `scopesPolicySet` defaults to `"oauth2Scopes"`. Enabling overrides to attach
  one script therefore changes the token format. Read the block's defaults from
  `?_action=template` and set what you mean.
- There is **no** per-client (or realm) hook for
  `OAUTH2_SCRIPTED_JWT_ISSUER[_NEXT_GEN]` anywhere in AIC — see
  `docs/api/13-script-contexts.md`.
- Runtime behaviour of these scripts (including which need function entry
  points) is in `docs/api/12-script-bindings-matrix.md`.

## Update quirks (critical for PUT)

When mutating an OAuth2 client, before sending the `PUT` body:

1. **Strip top-level `_id`, `_rev`, `_type`, and `_provider`.** The server
   rejects a `PUT` body containing these server-managed fields with
   `400 {"message":"Invalid attribute specified."}`. `_rev` must not be kept,
   and OAuth2 client update does not use `If-Match`.
2. **Strip all `*-encrypted` fields recursively.** These hold AES-wrapped values
   whose transport key differs per cluster — sending them back produces
   gibberish secrets. frodo-lib walks the object and removes any key ending in
   `-encrypted` (`deleteDeepByKey`). We must do the same. On the 2026-06-14
   tenant version, a freshly-set `userpassword` read back as `null` with no
   `userpassword-encrypted` sibling; the strip is still mandatory because this
   echo behavior is version-dependent.
3. **Use plain `PUT` for create and update.** No `If-Match` or `If-None-Match`
   header is needed. `PUT` to a new id creates the client and returns 201; `PUT`
   to an existing id updates and returns 200. **`PUT` replaces the whole object
   — AM does not re-apply defaults to groups you omit (2026-08-25).** A create
   body carrying only `coreOAuth2ClientConfig`, `advancedOAuth2ClientConfig` and
   `coreOpenIDClientConfig` returned 201 with an empty
   `signEncOAuth2ClientConfig`, and every subsequent token request for that
   client failed
   `400 {"error":"invalid_request","error_description":"Unknown Signing Algorithm"}`
   — a failure that reads like a realm problem and is nowhere near the client
   you just wrote. Build the body from
   `POST …/agents/OAuth2Client?_action=template` and override fields on top of
   it, or read-modify-write an existing client.
4. **Decide on `userpassword` etc.**: if the corresponding `-encrypted` was
   stripped or absent, leave the plain field as-is. `null`/unset preserves the
   existing write-only secret on this tenant version.

Failing to strip `-encrypted` is the #1 way to silently corrupt OAuth2 client
secrets. Build this into the Rust client as a hard pre-flight.

## Editing OAuth2 clients — pull / edit / push (verified 2026-06-14)

OAuth2 client edits are managed as JSON files under the workspace:

```bash
aic oauth pull client-b
$EDITOR workspace/<tenant>/oauth/alpha/client-b.json
aic oauth push client-b
```

`pull` writes both the editable export and the last-synced snapshot:

- Export: `workspace/<tenant>/oauth/{realm}/{id}.json`
- Snapshot: `workspace/<tenant>/oauth/{realm}/.snapshots/{id}.json`

`push` reads the local export, fetches the remote client, and compares remote
content to the snapshot after stripping `_rev` recursively. If remote still
matches the snapshot, the local file is safe to push. If remote has drifted, the
command blocks and asks the user to re-pull or pass `--force`. `--force`
overwrites remote with the local export and then refreshes only the snapshot; it
does not clobber the user's local file.

If the remote client id does not exist, `aic oauth push <id>` creates it with
plain `PUT …/OAuth2Client/{id}`. A successful create returns 201. After create,
the CLI re-reads the client and stores that as the snapshot.

Delete is explicit and non-interactive:

```bash
aic oauth delete client-b --force
```

Delete removes the remote client and any local snapshot, but leaves the editable
export file in place.

## Examples

```bash
# List first OAuth2 client in alpha
$SCRIPTS/verify-endpoint.sh \
  "/am/json/realms/root/realms/alpha/realm-config/agents/OAuth2Client?_queryFilter=true&_pageSize=1" \
  --header "Accept-API-Version: protocol=2.1,resource=1.0"

# Read OIDC provider service
$SCRIPTS/verify-endpoint.sh \
  "/am/json/realms/root/realms/alpha/realm-config/services/oauth-oidc" \
  --header "Accept-API-Version: protocol=2.1,resource=1.0"
```

## Redirect URIs

`coreOAuth2ClientConfig.redirectionUris` is the allow-list for
`authorization_code`. The `redirect_uri` on `/authorize` and `/access_token`
must match a registered value **exactly** (scheme, host, port, path).

**Plain `http` is accepted, including a non-localhost host.** A confidential
client whose only redirect URI was `http://` on a non-loopback host stored that
value and read it back (GET 200, 2026-09-03). No HTTPS is required for the URI
to register. Matching is still exact: changing the host the browser uses without
rewriting this list fails at the token exchange with `invalid_redirect_uri`.

`0.0.0.0` is not a usable redirect host — the browser is never redirected to it.

The authorize endpoint itself is
`POST`/`GET /am/oauth2/realms/root/realms/{realm}/authorize`. Driving it from a
session cookie is in
[09-journeys.md](09-journeys.md#turning-tokenid-into-an-authorization-code).

## Pinning the sign-in journey (`treeName`)

`advancedOAuth2ClientConfig.treeName` is how an application chooses which
journey its users sign in with. It matters more than it looks, and it changes
how the client can be tested — this is the section to read before wiring an app
to a demo-owned tree.

### It is the only thing that selects the journey

Passing `authIndexType=service&authIndexValue=<tree>` on the authorize URL does
**not** work for a browser. AM's 302 from `/authorize` to the hosted login UI
keeps those parameters only inside `goto`, so the UI runs the realm's **Default**
journey — a different tree on every tenancy, which is exactly the failure this
field exists to prevent.

Measured 2026-09-03, one variable at a time, on `GET /authorize` with no
session, `authIndexType`/`authIndexValue` present and absent in each arm:

- `treeName` is `"[Empty]"` → `302 /am/UI/Login?realm=/{realm}&goto=…`. No
  journey is named, so the hosted UI runs the realm's Default.
- `treeName` is `"TxnDemoLogin"` → `302 /am/UI/Login` with
  `authIndexType=composite_advice`, `authIndexValue=<Advices>…</Advices>`,
  `goto=<the original authorize URL>` and `oauthObjectKey=…`.

The `authIndexType`/`authIndexValue` on the request made **no difference** in
either arm.

### AM implements the pin as transactional authorization

The advice is a `TransactionConditionAdvice`, not an
`AuthenticateToServiceConditionAdvice`:

```xml
<Advices>
    <AttributeValuePair>
        <Attribute name="TransactionConditionAdvice"/>
        <Value>bae1ab86-6d26-4648-9d9c-0bf2afe53e0b</Value>
    </AttributeValuePair>
</Advices>
```

The transaction is bound to **that one authorize request**, not to the session
and not to the tree. Two consequences, both measured:

- **A pre-authenticated session does not satisfy it.** Authenticate against the
  tree by name, then `POST /authorize` with the cookie, and AM answers with a
  fresh advice and no code — the recipe in
  [09-journeys.md](09-journeys.md#turning-tokenid-into-an-authorization-code)
  stops working the moment `treeName` is set. This is the thing that keeps
  catching us out.
- **The advice must be resumed, not re-requested.** Satisfying the advice and
  then issuing a _new_ `/authorize` produces another advice, indefinitely.

### Driving a tree-pinned client headlessly

Three steps. `<advice>` is the `authIndexValue` from step 1, URL-encoded.

```http
1.  GET /am/oauth2/realms/root/realms/{realm}/authorize?client_id=…&response_type=code
        &redirect_uri=…&scope=…&state=…
    -> 302 /am/UI/Login?authIndexType=composite_advice&authIndexValue=<advice>
            &goto=<the original authorize URL>&oauthObjectKey=…

2.  POST /am/json/realms/root/realms/{realm}/authenticate
         ?authIndexType=composite_advice&authIndexValue=<advice>
    accept-api-version: protocol=1.0,resource=2.1
    -> the pinned tree's callbacks; fill and re-POST -> tokenId

3.  POST <goto>
    Cookie: <cookieName>=<tokenId>
    decision=allow&csrf=<tokenId>
    -> 302 <redirect_uri>?code=…
```

Step 3 posts the **`goto` URL** — it already carries every authorize parameter,
so do not rebuild it. Keep its query as the query: a POST without the `TxId`
that is in it, or with it only in the body, starts a new transaction.
`oauthObjectKey` makes no difference, in the query, the body or both (measured
2026-12-29; the 2026-09-03 note that it re-issued the advice from the body did
not repeat).

If step 1 was itself a POST with a form, `goto` has only `TxId` and
`oauthObjectKey`. A GET of it is a 400 `invalid_request`,
`Missing parameter, 'client_id'`. POST the form again, with the `csrf`, to
`authorize?TxId=…`.

A `GET` of `goto` instead of a `POST` returns AM's `OAuth2 Authorization Server`
HTML shell — a browser resolves that client-side, a script cannot. Post the
decision. Where the client skips the consent page ("The flow" below), the `GET`
gives the code.

Reading the resulting token by hand, with `jq` alone:

```sh
jq -R 'split(".") | .[0], .[1]
       | gsub("-"; "+") | gsub("_"; "/")
       | @base64d | fromjson'
```

The two `gsub`s are not optional: `@base64d` in jq 1.8.2 takes the standard
alphabet only, and a JWT part containing base64url's `-` or `_` fails with
`is not valid base64 data` (measured 2026-09-03). Missing padding it handles by
itself.

### What a pinned client's transaction accepts (verified 2026-12-29)

Realm `alpha`, a throwaway client, user and journeys, deleted afterwards.

| Request                                                                   | Answer                                                                                                     |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `authorize`, GET or POST, no session or any session                       | 302 to the login page with a new advice, a session the same journey made by name included                  |
| the same with a scope the client lacks                                    | the `invalid_scope` redirect, session or not                                                               |
| a POST with `decision=deny` or a wrong `csrf`, before the journey         | a new advice                                                                                               |
| `goto` before the journey is done                                         | a new advice                                                                                               |
| `goto` with the session the journey gave                                  | the code, once; the same again gives a new advice. So are its other parameters: see below                  |
| `goto` with that session, by POST with `decision=deny`, or a wrong `csrf` | the `access_denied` redirect, and the 400 `bad_request` page                                               |
| `goto` with another live session, or none, after the journey              | 302 to the login page with `authIndexType=service&authIndexValue=<tree>`; the transaction can still finish |
| the advice again, without a session, after its journey succeeded          | 500, `{"code":500,"reason":"Internal Server Error","message":"Unable to approve transaction"}`             |

- `goto` has the request's parameters, then `TxId`, whose value is the UUID in
  the advice, and `oauthObjectKey`.
- The journey runs as it does by name. A script reads `composite_advice` as
  `requestParameters.authIndexType`.
- With a session cookie the journey still runs, even where that session came
  from the same journey. `existingSession` is bound and `username` is in the
  node state. Success gives a new `tokenId`, and the older session stays alive.
- **The id token has no `acr`**, unless the client has `defaultAcrValues`: then
  it is the first of them. `auth_time` is that of the new login. `acr_values`
  on the request does not avoid the advice.

- **The transaction does not hold on to the request.** With the `TxId`, a
  changed `scope` gives a code with the changed scope, and a changed `state`, an
  added `nonce` or `code_challenge` and another `oauthObjectKey` are taken.
- A `TxId` that was never issued gets a new advice, like none at all.
- After the approval, a refusal does not use the transaction up: a bad `csrf` is
  the 400 page even with a bad scope or a `deny`, and `deny` with a bad scope is
  `access_denied`.
- A journey that fails is the usual 401 `Login failure`. `goto` then gets a new
  advice. The first advice can still be tried again, and once its journey
  succeeds the first `goto` gives the code.
- Two logins started from one advice: the first to finish is a 200, the second
  the 500 above.

### Default ACR values (verified 2026-12-29)

`coreOpenIDClientConfig.defaultAcrValues` on a client without a `treeName`:

- Values that are not keys of the provider's `advancedOIDCConfig.loaMapping`
  change nothing. The code is issued and the id token's `acr` is `"0"`. With no
  session the redirect is the plain login page. An `acr_values` that is not a
  key does nothing either, and it replaces the client's defaults.
- When any of the values is a key mapped to `[Empty]`, `authorize` goes to the
  login page with `authIndexType=service&authIndexValue=[Empty]`, with a session
  or without one, and gives no code.

Not measured: a key mapped to a journey, and an `acr_values` that is a key. Of a
client with a `treeName`: the id token's `acr` when `acr_values` was sent or when
its first default is a key, and how long its transaction can still be finished.

### Terraform

`pingoneaic_oauth2_client`'s `advanced.tree_name` carries it, and
`resource_prefix` is applied on the wire — so point it at the journey resource
(`tree_name = pingoneaic_journey.login.name`) rather than repeating the literal.
It defaults to `"[Empty]"`, which means **an apply clears a `treeName` somebody
set in the console**. If the field is not in the configuration, Terraform owns
it as unset.

## Authorization code from a journey session (verified 2026-12-27)

What `authorize`, `access_token` and `userinfo` do for a session a journey made,
with next-gen claims and access-token scripts. One throwaway confidential client
(`authorization_code` only, `client_secret_post`, implied consent, stateless
tokens, no `treeName`), a throwaway user and a one-node journey. All deleted
afterwards.

### The flow

- `POST /am/oauth2/realms/root/realms/alpha/authorize` with the session cookie
  and a form gives a 302 to the `redirect_uri` with `code`, `iss`, `state` (only
  if sent) and `client_id`, in that order. The POST needs `decision=allow` and
  `csrf=<tokenId>` whether consent is implied or not.
- **A GET skips the consent page** only when the client's `isConsentImplied` and
  `clientsCanSkipConsent` are both true. The second is the client's own
  (`overrideOAuth2ClientConfig`, `false` in a new client) where
  `providerOverridesEnabled` is on. A GET then gives the same 302, and ignores
  `decision` and `csrf`: `decision=deny` gives a code too. Otherwise every GET
  is the 200 consent page, those two parameters or not. All four combinations of
  the two settings were tried.
- `POST …/access_token` gives `access_token`, `scope` (space-joined, in the
  order of a Java `HashSet` and not the request's: `openid zz1` comes back as
  `zz1 openid`, in the tokens and in what scripts read too), `id_token`, `token_type: "Bearer"`, `expires_in: 3599` and
  `nonce` when one was sent. Without the `openid` scope there is no `id_token`
  and the claims script does not run.
- `/am/oauth2/alpha/access_token` works as well as the long path.
- One session can be exchanged any number of times.

### The scripts

- The access token modification script runs first, then the claims script. The
  second sees what the first put on the session and on the user.
- **`session` is bound in both next-gen scripts at `access_token`**, which it is
  not on the password and client credentials grants, and it is not bound at
  userinfo (`ReferenceError`). Its members are in
  [12](12-script-bindings-matrix.md#session-on-an-authorization_code-exchange-verified-2026-12-27).
- `openidm.patch` of the user from the claims script persists, at both
  `access_token` and userinfo.
- `requestProperties.requestParams` lists `code`, `grant_type`, `redirect_uri`
  (if sent) and `client_id`, in that order; `client_secret` is filtered out. It
  is empty at userinfo.
- May-act scripts run between the two: see
  [below](#may-act-scripts-on-a-code-exchange-verified-2026-12-29).
- A claims script that throws is `500 server_error`, `Error running OIDC claims
plugin`; a token script, `Error running access token modification plugin`.

### The tokens

Both headers are `{typ: "JWT", kid, alg: "RS256"}`.

| Token  | Claims                                                                                                                                                                                                                                                                                                                     |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id     | `at_hash`, `sub`, `auditTrackingId`, `subname`, `iss` (`https://<host>:443/am/oauth2/realms/root/realms/alpha`), `tokenName` `id_token`, `nonce`?, `sid`, `aud`, `c_hash`, `acr` `"0"`, `org.forgerock.openidconnect.ops`, `s_hash` (only with `state`), `azp`, `auth_time`, `realm`, `exp`, `tokenType` `JWTToken`, `iat` |
| access | `sub`, `cts` `OAUTH2_STATELESS_GRANT`, `auth_level`, `auditTrackingId`, `subname`, `iss`, `tokenName` `access_token`, `token_type`, `authGrantId`, `nonce`?, `client_id`, `aud`, `nbf`, `grant_type`, `scope` (a list), `auth_time`, `realm`, `exp`, `iat`, `expires_in` `3600`, `jti`                                     |

- `org.forgerock.openidconnect.ops` is the same in every id token of one session.
- **AM's own values win in the id token** over the claims script's, unless
  `overrideableOIDCClaims` names the claim: see
  [below](#claims-a-script-may-override-verified-2026-12-29). A returned text
  `sub` replaces AM's, with the returned `subname` or none. Any other name is added, nulls dropped.
- **A token script can change most of the access token's own claims.**
  `setField` of `sub`, `scope` or `exp` replaces it: the body's `scope` and
  `expires_in` follow, a scope without `openid` gives no id token, and a past
  `exp` is a 200 with a negative `expires_in` and a token userinfo refuses. A
  null inside an object is kept; a null field and `removeTokenName()` leave the
  claim out. The emulator refuses to set those names.
- Userinfo sends the script's values as they are, those names and nulls
  included.
- With no script set on the client or the provider, the realm's default claims script answers
  `profile` and `email` (`given_name`, `family_name`, `full_name`, `name`,
  `username`, `phone_number`, `email`).

### Claims a script may override (verified 2026-12-29)

`overrideableOIDCClaims`, with the realm's list left at `[]` and
`alwaysAddClaimsToToken` on. The client's list counts only with
`providerOverridesEnabled`: without it AM runs the realm's script, not the
client's. A list alone changes nothing; the claims script has to return the
claim.

| The script returns                                                                                                                                                                                        | Claim not in the list | Claim in the list |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------------- |
| `iss`, `aud`, `exp`, `iat`, `auth_time`, `nonce`, `acr`, `azp`, `realm`, `at_hash`, `c_hash`, `s_hash`, `tokenName`, `tokenType`, `auditTrackingId`, `org.forgerock.openidconnect.ops` that AM writes too | AM's value            | the script's      |
| one of those AM left out of this token (`nonce` or `s_hash` with none sent)                                                                                                                               | the script's          | the script's      |
| `sid`, or a claim AM never writes (`amr`, `jti`, `nbf`, any other name)                                                                                                                                   | the script's          | the script's      |
| `sub`, a string                                                                                                                                                                                           | the script's          | the script's      |
| `sub`, not a string                                                                                                                                                                                       | AM's                  | 500, see below    |
| `subname` without `sub`                                                                                                                                                                                   | AM's                  | AM's              |
| null                                                                                                                                                                                                      | AM's, or no claim     | AM's, or no claim |

- Names match exactly: `ISS`, `Acr` and ` aud` do nothing. AM reorders the
  stored list.
- **Some claims have a type**, checked when the script's value is the one taken:
  a string for `iss`, `sub`, `jti` and `aud` (or each element of its list), a
  number for `exp`, `iat` and `nbf`. Anything else is `500 server_error`,
  `Value is not of the required type. Required, String, actual,
java.lang.Double` (or `Date`; `java.util.ArrayList`,
  `java.util.LinkedHashMap`, `java.lang.Boolean`, `java.lang.String`). The other
  names take any type.
- An empty `sub` is `400 invalid_client`, `Subject Identifier must not be null.`,
  listed or not.
- With several wrong, `sub` is reported before `aud` and `jti`, `iss` before
  `exp` and `iat`, `exp` before `iat`, and `nbf` before `jti`.
- `exp`, `iat` and `nbf` lose their fraction (`-1.5` gives `-1`). An `aud` list
  of one becomes a string, and an empty one leaves `aud` out. Other numbers are
  written as doubles (`5.0`).
- The token response's own `nonce` stays the request's, and userinfo sends the
  script's values as they are whatever the list says.

### May-act scripts on a code exchange (verified 2026-12-29)

Next-gen scripts, set on the client with `providerOverridesEnabled`. A client
`PUT` that names a script the realm lacks is a 400.

- The order is: access token modification, `accessTokenMayActScript`,
  `oidcMayActScript`, claims. Each sees the session properties the ones before
  it set. Neither may-act script runs at userinfo.
- `accessTokenMayActScript` stamps the access token, and the refresh token when
  there is one ([below](#refresh-tokens-verified-2026-12-29)), and runs without
  the `openid` scope. `oidcMayActScript` stamps the id token only, and needs that
  scope.
- **The access token script's `setMayAct` and `setAct` stay** unless
  `accessTokenMayActScript` sets the same one. `setMayAct(null)` there makes the
  claim JSON null, and leaves `act` alone.
- The id token takes nothing from the access token: `getMayAct()` and
  `getAct()` are null in `oidcMayActScript`. What it sets wins over a `may_act`
  the claims script returns.
- A throw in either is `500 server_error`, `Error running may_act script`.
- `session` is bound. `identity.getName()` is the user's `_id`. `scopes` is the
  token's in the first and `[]` in the second. `requestedScopes` is unbound.

`token.getField(name)`:

| Token  | Gives                                                                                                                                                                                                  | Throws, class prohibited                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| access | each claim in "The tokens" by name, whatever the modification script `setField`, and its `may_act` and `act`                                                                                           | `scope` (`java.util.LinkedHashSet`), `cts` (`org.forgerock.am.cts.api.tokens.TokenType`) |
| id     | `sub`, `subname`, `aud`, `exp`, `iat`, `auth_time`, `acr`, `realm`, `iss`, `tokenName`, `tokenType`, `auditTrackingId`, `at_hash`, `c_hash`, `s_hash`, `sid`, `azp`, `org.forgerock.openidconnect.ops` | none                                                                                     |

Any other name is null. `nonce` gives the access token's; the id token's was not
read. A field the
modification script `setField` on the access token reads back whatever its type:
string, number, boolean, object, array, or an `aud` with several values. An
object read this way is the token's own, so changing it changes the claim. None
of those fields exist on the id token, whose `aud` is the client id as a string.

### Refresh tokens (verified 2026-12-29)

Throwaway confidential and public clients with the `refresh_token` grant,
stateless tokens, and the realm's `refreshTokenGracePeriod` at 0.

**The refresh token** is an RS256 JWT with, in order: `sub`, `cts`,
`auth_level`, `auditTrackingId`, `subname`, `iss`, `tokenName` `refresh_token`,
`token_type`, `authGrantId`, `client_id`, `sid`, `aud`, `acr`, `nbf`, `ops`,
`grant_type`, `scope`, `auth_time`, `realm`, `exp`, `iat`, `expires_in`, `jti`.
`sid` and `ops` are there only with the `openid` scope, and are the id token's
`sid` and `org.forgerock.openidconnect.ops` (not tried with a claims script that
returns its own `sid`).

- A code exchange gives one when the client has the grant, unless
  `issueRefreshToken` is off. A refresh gives a new one, with a full lifetime of
  its own, unless `issueRefreshTokenOnRefreshedToken` is off: the old one can
  then be used again. Both were turned off on the client only.
- The client's `refreshTokenLifetime` wins over the realm's (604800). On the
  client, 0 is the realm's and `-1` gives an `expires_in` of 251603667001.
- **It works once.** A second use is refused and revokes nothing. The access
  token from before a refresh stays valid.
- **Exchanging the authorization code a second time revokes every access and
  refresh token of the grant**, those that refreshing gave included.
- Five refreshes with one token sent at once were each a 200.
- It outlives the session: a refresh after logout is a 200, and so is userinfo
  with the access token from before it. A user who is
  inactive or deleted is refused.
- `scope` may ask for fewer of the scopes first given, in any order and with
  duplicates; empty is all of them. The new refresh token keeps them all.
  Without `openid` there is no id token. The client's own scopes are not looked
  at again.
- Other parameters are ignored, and are in `requestParams`.

The body is a code exchange's without `nonce`. The access token has the first
one's `authGrantId` and `auth_time`, `grant_type` `refresh_token` and no
`nonce`. The id token has the first one's `sid`, `ops`, `acr` and `auth_time`,
and no `nonce`, `c_hash` or `s_hash`.

Refusals, checked in this order. None of them uses the token up.

| Case                                                                            | Answer                                                                                                        |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| no `refresh_token`, or an empty one                                             | 400 `invalid_request`, `Missing parameter, 'refresh_token'`                                                   |
| an unknown client, a wrong secret or none                                       | 400 `invalid_client`, `Client authentication failed`                                                          |
| a client without the grant, lost since or never had                             | 400 `unauthorized_client`, `The client is not authorized to request an authorization code using this method.` |
| text that is not one, another client's, used, expired, revoked, or no such user | 400 `invalid_grant`, `grant is invalid`                                                                       |
| a scope it was not given                                                        | 400 `invalid_scope`, `Unknown/invalid scope(s)`                                                               |

**The scripts run again, without `session`**, which is unbound in the access
token, may-act and claims scripts even while the session lives. `identity`
works. In the access token script:

- `getGrantType()` is `refresh_token`, `getNonce()` null, `getAuthTimeSeconds()` the
  login's and `getAudience()` `[<client id>]`. `getField("scope")` throws for `java.util.HashSet`, where a code
  exchange throws for `java.util.LinkedHashSet`. `getScope()` has the scopes
  asked for.
- `setScope` changes the access token's `scope`, and what the claims script and
  userinfo see. The body's `scope`, whether there is an id token, and the new
  refresh token do not follow.
- A throw is the usual 500, and the refresh token can be used again.

What a script sets, and where it goes:

| Set by                                             | Access token | Its refresh token | Later refreshes                       |
| -------------------------------------------------- | ------------ | ----------------- | ------------------------------------- |
| `setAct`, `setMayAct`, `setAuthLevel`              | yes          | yes               | yes, and the script reads them        |
| `accessTokenMayActScript` (one run for both)       | yes          | yes               | yes, even if it does not set it again |
| `setClaims`                                        | yes          | yes               | no                                    |
| `setPermissions`, `setNonce`, `setField("aud", …)` | yes          | no                | no                                    |
| `setExpiryTime`                                    | yes          | no                | no                                    |
| `setField` of another name                         | yes          | see below         | see below                             |

On a refresh `accessTokenMayActScript` reads a carried `may_act` from
`getMayAct()` and `getField`, and its `getField("scope")` throws for
`java.util.HashSet` too. `oidcMayActScript` starts from null each time.

### Persistent claims (verified 2026-12-29)

The provider's `advancedOAuth2Config.persistentClaims`, a list of claim names,
unset (`{}`) or `[]` by default. **A claim it names, set by the access token
script, survives a refresh. One it does not name is dropped.**

- At the code exchange only the refresh token differs: it has the listed claims
  that the script set, after `jti`. Objects, lists and numbers keep their shape.
- On a refresh each is in the new access token **before the script runs**, so
  `getField(name)` and `getCustomFields()` read it, and in the new refresh token
  after it. The script's `setField` replaces it in both, and
  `setField(name, null)` clears it from both for good. Numbers print as doubles
  in `getCustomFields()` (`7.0`). A narrower `scope` keeps the claims. The id token never has them.
- A refresh token made before the list was set carries nothing, but what the
  script sets on that refresh is carried from then on. After the list is
  emptied, a claim an earlier refresh token holds is neither read nor carried.
- **A claim of AM's own can be listed, and changes nothing**: `scope`, `aud`,
  `nonce`, `auth_level`, `grant_type`, `permissions` and `claims` were tried.
- A list with an empty string in it is stored as `[]`.

### Refusals at `authorize`

| Case                                           | Answer                                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| no scope, and no default scope                 | redirect, `invalid_scope`, `No scope requested and no default scope configured`                          |
| a scope the client lacks                       | redirect, `invalid_scope`, `Unknown/invalid scope(s)`                                                    |
| no `decision`, or `deny`                       | redirect, `access_denied`, `Resource Owner did not authorize the request`                                |
| `response_type=token`, client has `code`       | redirect **in the fragment**, `unsupported_response_type`, `Client does not support this response type.` |
| no session, or one that ended                  | 302 to `https://<host>:443/am/UI/Login?realm=/alpha&goto=<the authorize URL>`                            |
| a `redirect_uri` that is not registered        | 400 HTML, `redirect_uri_mismatch`, `The redirection URI provided does not match a pre-registered value.` |
| an unknown client                              | 400 HTML, `invalid_client`, `Client authentication failed`                                               |
| `response_type=zz`, `code zz` or `none`        | redirect, `unsupported_response_type`, `Response type is not supported.`                                 |
| a GET with no `response_type`, or an empty one | redirect, `invalid_request`, `Missing parameter, 'response_type'`                                        |
| the same as a POST                             | **500** HTML, `server_error`, `Missing parameter, 'response_type'`                                       |
| no `csrf`, or a wrong one (a POST)             | 400 HTML, `bad_request`, no description                                                                  |

With several wrong at once (2026-12-29) the order is: an unknown client, a bad
`redirect_uri`, a bad `response_type`, a missing or wrong `csrf`, `deny`, a bad
scope. A client with a pinned journey keeps its approval through each of them.
No session comes before a bad scope
(2026-12-27).

`token`, `id_token`, `code token` and `device_code` get the message about the
client, so AM knows those types. `CODE` gets the other one. With `token` or
`id_token` among the words, known or not, the refusal is in the fragment:
`<redirect_uri>#error_description=…&iss=…&state=…&error=…`.

**The words of a `response_type` are a set** (2026-12-29). `code code` and
`code` with a space after it give a code, and `id_token code` is as good as the
registered `code id_token`. A space before or between the words is the
`Response type is not supported.` refusal, as is a space alone.

**The `redirect_uri` is used as it is registered**, not normalised
(2026-12-29): `https://app.example.com` gives `https://app.example.com?code=…`,
and `cb?a=b%20c'd` gives `cb?a=b%20c'd&code=…`. A registered `cb?` gives
`cb?&code=…`, but `cb?error_description=…` and `cb#error_description=…` for a
refusal. One with a fragment is the `redirect_uri_mismatch` page, registered or
not.

The values of a refusal are encoded for a URL, not as a form is: a space is `%20`,
and `/ : ? @ , ; ! $ ' ( ) * ~` stay as they are. The redirect with a `code`
encodes them as a form (`+`, `%2F`) (2026-12-29).

`authorize` does not look at `code_challenge_method`: with `zz`, `s256` or
`PLAIN` it gives a code all the same. The exchange then answers 400
`invalid_request`, `Invalid code challenge method specified.`, or without a
`code_verifier` the usual `code_verifier parameter required`. A
`code_challenge_method` without a `code_challenge` is as good as neither: the
exchange works without a verifier, and with one is 400 `invalid_grant`, `The
provided access grant is invalid, expired, or revoked.` (all 2026-12-29).

A redirect carries `error_description`, `iss`, `state`, `error`. The HTML is
titled `OAuth2 Error Page` and holds the error in a `pageData` script variable.
With no `redirect_uri` a client with one registered URI gets its code. An
exchange that leaves it out too is 200; one that then names it is
`invalid_grant`.

### Refusals at `access_token`

All 400 with `{error_description, error}` unless noted.

| Case                                                                       | Answer                                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| an unknown or used code, a missing `redirect_uri`, a wrong `code_verifier` | `invalid_grant`, `The provided access grant is invalid, expired, or revoked.`                                      |
| a code past its lifetime                                                   | `invalid_grant`, `Authorization code expired.`                                                                     |
| another `redirect_uri`                                                     | `redirect_uri_mismatch`                                                                                            |
| a wrong or missing secret, an unknown client                               | `invalid_client`, `Client authentication failed`                                                                   |
| HTTP Basic from a `client_secret_post` client                              | **401** `invalid_client`, `Invalid authentication method for accessing this endpoint.`                             |
| no `code`                                                                  | `invalid_request`, `Missing parameter, 'code'`                                                                     |
| no `grant_type`                                                            | `invalid_request`, `Grant type is not set`                                                                         |
| an unknown `grant_type`                                                    | `unsupported_grant_type`, `Unknown Grant Type`                                                                     |
| a grant the client lacks                                                   | `unauthorized_client`, `The authenticated client is not authorized to use this authorization grant type.`          |
| a challenge was sent and the verifier was not                              | `invalid_grant`, `code_verifier parameter required`                                                                |
| the session was logged out after `authorize`                               | **500** `server_error`, `Invalid session ID.Session not found. This likely means it has expired and been removed.` |

Using a code twice also revokes the access token the first use gave: userinfo
answers it 401. An access token past its lifetime is 401 there too, and 401 with
an empty body at `/openidm`. `code_challenge` with no method is `plain`. A bearer AM does not
know, or none, is 401 `invalid_token` at userinfo.

## Quirks

- **Inherited values.** A field shown as `{"inherited": true, "value": [...]}`
  means it falls through to the provider service. To override, set
  `"inherited": false` and put the local value. Reading back will show the
  override.
- **`_id` is the client_id.** No separate `name` field.
- **Provider `_id` is empty string.** That's intentional — there's one provider
  service per realm.
- **`_rev` is a stringified int that goes negative** (`"-129686093"`). Treat as
  opaque string.
- **`coreUmaClientConfig`** present even on non-UMA clients with empty fields —
  don't strip it.
- **`advancedOAuth2ClientConfig.allowedResourceServerAudienceValues` is the only
  way to get a caller-chosen `aud`** into an access token without a modification
  script — and it works **only** on token-exchange requests, gated by
  `acceptAudienceParametersInTokenExchangeRequests`. Ordinary grants ignore an
  `audience` parameter silently. Full behaviour, including which of the two
  clients in an exchange the fields are read from, is in
  [22-token-exchange.md](22-token-exchange.md#setting-the-aud-claim--the-audience-whitelist)
  (verified 2026-08-27). Not to be confused with the provider's
  `advancedOAuth2Config.allowedAudienceValues`, which is **inbound**: extra
  audiences accepted when verifying client-authentication JWTs.

## Verified against

- 2026-12-29, realm `alpha`: refresh tokens and `persistentClaims`, by
  `authorize`, `access_token` and `userinfo` requests with throwaway clients,
  scripts, a journey and users. The realm's `persistentClaims` was changed for
  the runs and put back; its other settings were not. The rest was then deleted.
- 2026-12-29, realm `alpha`: `overrideableOIDCClaims`, on throwaway clients with
  an empty, a partial and a full list, 74 script results each exchanged under an
  empty and a full list, overrides on and off. The realm's own list was not
  changed. The clients, scripts, journey and user were deleted afterwards.
- 2026-12-29, realm `alpha`: `treeName`, `defaultAcrValues` and the two may-act
  scripts on a code exchange, by `authorize`, `authenticate` and `access_token`
  requests with throwaway clients, scripts, journeys and a user. Everything was
  then deleted (`GET` 404).
- 2026-12-27, realm `alpha`: the flow, tokens and refusals of "Authorization
  code from a journey session", sequences of
  `authorize`, `access_token` and `userinfo` with throwaway clients. The
  clients were then deleted (`GET` 404).
- Tenant: `<your-tenant>.forgeblocks.com`, realms `alpha` and `bravo`
- Date: 2026-09-08
- Calls: `GET …/realm-config/services/oauth-oidc` with
  `Accept-API-Version: protocol=2.1,resource=1.0` in both realms (200 each).
  **`grantTypes` is under `advancedOAuth2Config` (38 keys), not
  `coreOAuth2Config` (11 keys)** — `coreOAuth2Config` has no `grantTypes` key
  at all, and holds `accessTokenLifetime`, `accessTokenMayActScript`,
  `oidcMayActScript`, `refreshTokenLifetime`, `scopesPolicySet`,
  `statelessTokensEnabled`, `usePolicyEngineForScope` and four others. The
  elided comment in the shape block above claimed `coreOAuth2Config` held
  "grant types allowed" and was wrong; it is corrected.
  `tokenExchangeClasses` and
  `acceptAudienceParametersInTokenExchangeRequests` are also under
  `advancedOAuth2Config`; `accessTokenMayActScript` is under
  `coreOAuth2Config` and read `[Empty]` in alpha.
  **The two realms are a discriminating pair**: both carry byte-identical
  `tokenExchangeClasses` (all four exchangers — access→access, id→id,
  access→id, id→access), while only bravo's `grantTypes` contains
  `urn:ietf:params:oauth:grant-type:token-exchange`. So a configured exchanger
  does **not** imply the grant is enabled, and `tokenExchangeClasses` alone
  cannot answer "can this realm exchange" — it is constant across a realm that
  can and one that cannot. This confirms the 2026-08-27 finding in
  [22](22-token-exchange.md) from the provider side.
  A tenth top-level group, `aiAgentsConfig`
  (`aiAgentsEnabled: false`, `aiAgentsIdentityObjectMapping: []`), is present in
  both realms and absent from every earlier capture. Read-only: no `PUT` was
  attempted, so provider writes remain unverified.

- Tenant: `<your-tenant>.forgeblocks.com`, realm `bravo`
- Date: 2026-09-03
- Calls: `GET …/OAuth2Client/TxnDemo_web` (200).
  `coreOAuth2ClientConfig.redirectionUris.value[0]` is `http://` with a
  non-localhost host and path `/callback`.
  `advancedOAuth2ClientConfig.grantTypes.value` is `["authorization_code"]`
  only. `treeName` was flipped `"[Empty]"` <-> `"TxnDemoLogin"` (two
  `aic oauth pull`/`push` round-trips, then a `terraform apply`) and
  `GET /authorize` re-run in each state, with and without
  `authIndexType`/`authIndexValue`: see
  [Pinning the sign-in journey](#pinning-the-sign-in-journey-treename). The
  three-step advice flow was driven to a `code` and an `access_token`; adding
  `oauthObjectKey` to step 3 returned an advice instead, which did not repeat on
  2026-12-29.
- Tenant: `<your-tenant>.forgeblocks.com`, realm `alpha`
- Date: 2026-08-15
- Calls: `POST …/OAuth2Client?_action=template` still returns the 115-field,
  six-group body. `POST …?_action=schema` matches the template except
  `advancedOAuth2ClientConfig.introspectionPolicySets`, which is in the template
  (default `[]`) and on 9/45 live clients as `{"inherited":false,"value":[]}`,
  but is **absent from the schema**. A GET of every OAuth2 client in `alpha`
  (45/45) produced no top-level keys and no group fields outside the 115-field
  template; no `*-encrypted` siblings were present on this tenant version. `PUT`
  of the raw template (no inherited wrappers, no
  `_id`/`_rev`/`_type`/`_provider`) to a new id `Terraform_oauth_probe_<ts>`
  returned 201; the subsequent GET wrapped the five non-override groups as
  `{inherited,value}` and left `overrideOAuth2ClientConfig` raw; `userpassword`
  read back `null`. `DELETE` of that probe returned 200 and a follow-up GET
  returned 404. Original clients were not modified. A subsequent create of
  `Terraform_TestAccessToken` from the typed catalog showed that the template
  defaults `allowedResourceServerAudienceValues: [""]` and
  `customProperties: [""]` are stored and read back as `[]`. The original
  `TestAccessToken` client was not modified.
- Date: 2026-08-07
- Calls: `POST …/realm-config/agents/OAuth2Client?_action=schema` returned 200;
  `tokenEndpointAuthMethod.enum` contained `client_secret_post`,
  `client_secret_basic`, `private_key_jwt`, `tls_client_auth`,
  `self_signed_tls_client_auth`, and `none`. Two clients differing only in
  `tokenEndpointAuthMethod` were created and used to probe `aic auth` in all
  four method combinations, twice, by different operators — **the two runs
  disagree** on whether a crossed pairing fails, and the reviewer's run had all
  four minting. See [17](17-jwt-bearer-user-tokens.md) for the detail; do not
  cite either run as establishing that the method must match. All probe clients
  were deleted and a client-list read confirmed none remained.
- Date: 2026-08-06
- Calls: `POST …/realm-config/agents/OAuth2Client?_action=template` with `{}`
  returned 200 and the 115-field, six-group body/counts above;
  `POST …?_action=schema` with `{}` returned 200 and exposed scalar choices
  under `enum` and array choices under `items.enum`. The three lifetime-field
  names above were present in the live template.
- Date: 2026-06-14
- Calls: `PUT …/realm-config/agents/OAuth2Client/test_oauth_probe` with no
  `If-Match` created the throwaway client (201), a second plain `PUT` updated it
  (200), `DELETE` removed it (200), and a follow-up `GET` returned 404. Sending
  server-managed top-level fields (`_id`, `_rev`, `_type`) in the PUT body
  produced `400 {"message":"Invalid attribute specified."}`. The throwaway
  `test_oauth_probe` client was cleaned up. A freshly-set `userpassword` read
  back as `null` with no `userpassword-encrypted` sibling on this tenant
  version.
- Date: 2026-05-17
- Calls: `GET …/realm-config/agents/OAuth2Client?_queryFilter=true&_pageSize=1`
  (200 OK, `_rev` present, multiple `-encrypted` fields observed),
  `GET …/realm-config/services/oauth-oidc` (200 OK).

## Source citations

- frodo-lib: `src/api/OAuth2ClientApi.ts` (lines 130-134 for `deleteDeepByKey`),
  `src/api/OAuth2ProviderApi.ts`.
- fr-config-manager: `packages/fr-config-pull/src/scripts/oauth2Agents.js`,
  `packages/fr-config-push/src/scripts/update-agents.js`.
- Ping docs:
  <https://docs.pingidentity.com/pingoneaic/latest/am-oauth2/rest-api-oauth2-client-admin-endpoint.html>

## Open questions / out of scope

- Does `?_action=create` on the provider service work, or is it
  auto-provisioned? In alpha it's already there. This remains untested and out
  of scope for OAuth2 client pull/push.
- OAuth2 client create is resolved: `PUT` with a non-existent id creates the
  client and returns 201.
