# 00 — Authentication

## Purpose

Mint an OAuth2 access token from a service account using the JWT bearer grant
(RFC 7523). The service-account token is the default
`Authorization: Bearer …` credential for authenticated CLI resource calls.
The CLI can also send an existing access token directly with
[`--bearer-env`](../CLI.md#use-a-bearer-from-your-environment).
`/monitoring/logs/*` uses separate API keys (see [08-logs.md](08-logs.md)).

## Token endpoint

| Op         | Method | Path                      | Notes                                                   |
| ---------- | ------ | ------------------------- | ------------------------------------------------------- |
| Mint token | `POST` | `/am/oauth2/access_token` | Root realm only. Do **not** add `/realms/...` segments. |

Form body (`application/x-www-form-urlencoded`):

```
client_id=service-account
grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
assertion=<signed-JWT>
scope=fr:idm:* fr:am:* fr:idc:esv:* fr:idc:cookie-domain:*
```

## JWT structure

Header:

```json
{ "alg": "RS256", "typ": "JWT" }
```

Claims:

```json
{
  "iss": "<SERVICE_ACCOUNT_ID>", // tenant service-account UUID
  "sub": "<SERVICE_ACCOUNT_ID>", // same as iss
  "aud": "https://<tenant>/am/oauth2/access_token",
  "exp": 1779019160, // now + ≤180s
  "jti": "<uuid>" // unique per request
}
```

Signed with **RS256** using the service account's RSA private key (delivered as
a JWK at account creation).

## Token response

```json
{
  "access_token": "eyJ...",
  "scope": "fr:am:* fr:idc:esv:* fr:idm:* fr:idc:cookie-domain:*",
  "token_type": "Bearer",
  "expires_in": 898
}
```

- TTL is nominally **898 seconds** (~15 min). On 2026-11-14, `aic whoami
--json` showed `expires_in` 898 seconds remaining. An earlier reported
  fresh-mint reading that day was 899 seconds; the historical record does not
  specify how it was captured, so it does not establish the token endpoint's
  raw lifetime. Refresh proactively at ~60s before expiry. `whoami --json` reports
  `expires_at`/`expires_in` without decoding the token; `access_token` is
  present only with `--token`.
  `whoami --min-ttl <secs>` returns the in-memory token when its remaining life
  meets the floor and otherwise asks the agent to mint; nothing is written to
  disk. On 2026-11-14, a cached remainder of 783s was below a floor of 803s,
  the agent minted, and the following `--json` reported 898. At that time,
  `--min-ttl 898` was refused before requesting a token and printed none. That
  up-front refusal has since been removed. The agent checks a fresh token
  against the raw `expires_in` from the endpoint; the CLI then checks remaining
  life from the agent's `expires_at` using a later timestamp. A floor at the
  token's full issued lifetime can fall short by the time the CLI checks it, so
  a slightly lower floor accommodates elapsed time. If a short reply came from
  an older daemon, the CLI recommends `aic session stop`. Raw token-endpoint
  lifetime, verified 2026-11-28: five `whoami --min-ttl 900` calls each made the
  agent mint, and each refusal named the endpoint's `expires_in` as `899s`;
  `whoami --json` straight after fresh mints reported 898–899 s remaining.
- `scope` may be a re-ordered subset of requested scopes — compare as a set.

### Access token format when supplying a token to the CLI

The service-account access token was a five-part compact JWE with header
`{"typ":"JWT","enc":"A128CBC-HS256","alg":"dir"}` (measured 2026-12-18 on
sandbox (orchestrator)). Its issuer and expiry claims are encrypted, so
`aic --bearer-env VAR` requires `--host <url>` for this token. The CLI's
expiry pre-check works only with a readable `exp` in the payload of a signed
JWT (JWS). If the tenant rejects a JWE with 401, the CLI reports
`exp: unavailable`.

## Who the service-account token is inside IDM (verified 2026-11-14)

`GET /openidm/info/login` with the service-account bearer returns 200. The
object has `_id`, `authenticationId`, and `authorization`. `authorization`
has `component`, `id`, and `roles`. On this call `component` was
`managed/svcacct` and `roles` were `internal/role/openidm-svcacct` and
`internal/role/openidm-authorized`. `openidm-admin` was not among them. The
same component and roles were recorded on 2026-08-10 in
[19-config-access.md](19-config-access.md); this call reconfirms them.

`GET /am/oauth2/realms/root/tokeninfo` with the same bearer returns 200,
with or without `Accept-API-Version: resource=1.0`. `scope` is a JSON array.
This call's array was `fr:am:*`, `fr:idc:esv:*`, `fr:idm:*`,
`fr:idc:cookie-domain:*`, `fr:idc:promotion:*`. The same names also appear
as top-level keys. A whitespace-separated `scope` string is the other shape
worth accepting. The body includes `access_token`; do not log it, and do not
log `authenticationId`, `authorization.id`, `sub`, or `_id`.

`aic whoami --idm` prints the component, the roles, and that `scope` list,
and states that a management scope is not the IDM admin role. `--json` adds
`admin_role`, which is true only when the roles include
`internal/role/openidm-admin`.

## Scopes (observed working in sandbox)

| Scope                    | Grants                                                           |
| ------------------------ | ---------------------------------------------------------------- |
| `fr:am:*`                | Full AM (scripts, OAuth2 clients, SAML, journeys, realm config). |
| `fr:idm:*`               | Full IDM (managed objects, mappings, schedules).                 |
| `fr:idc:esv:*`           | ESV CRUD + startup/restart.                                      |
| `fr:idc:cookie-domain:*` | Cookie domain management.                                        |
| `fr:idc:esv:read`        | Read-only ESV.                                                   |
| `fr:idc:esv:update`      | ESV write (no restart).                                          |
| `fr:idc:esv:restart`     | Trigger startup/restart only.                                    |

`SA_SCOPES` in `src/onboard/bootstrap.rs` is what onboarding actually grants:
`fr:idm:*`, `fr:am:*`, `fr:idc:esv:*`, `fr:idc:cookie-domain:*`, and — from
2026-10-26, for `aic promotion` — `fr:idc:promotion:*`. That is for an SA aic
**creates**; a pasted SA requests only the first four
(`EXTERNAL_SA_SCOPES`), because requesting a scope the SA lacks fails the whole
token (below). A stored scope list is never updated automatically. The
promotion **reads** need it (measured 2026-10-26: without it every
`/environment/promotion/*` GET is 403 "does not have sufficient scope" — see
`23-promotion.md`); whether it also authorises lock and promote writes is not
yet verified.

### Service-account scopes — two lists, and the SA owns neither

Verified against two production-pipeline tenants and the sandbox,
2026-10-26:

| Call                                                                    | Result                                                                                          |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /openidm/managed/svcacct/{own sa_id}?_fields=scopes`               | 200 — the SA can read its own granted scopes                                                    |
| `PATCH /openidm/managed/svcacct/{own sa_id}` (add `/scopes/-`)          | **403 `Access denied`** — it cannot grant itself one; nothing written                           |
| `/environment/promotion/*` with the scope neither granted nor requested | 403 `The access token does not have sufficient scope`                                           |
| the same on the sandbox, scope granted **and** requested                | 503 `No server is available` — the sandbox has no promotion service                             |
| token request naming a scope the SA is not granted                      | **400 `invalid_scope`** `Unsupported scope for service account` — no token at all, for any call |

A scope works only when it is on **both** lists: the tenant's SA record (what
tokens may carry, an admin's to change — console or re-onboarding) and
`scopes` in `.aic/config.toml` (what the agent's token request asks for,
`src/aic/auth.rs`). The sandbox SA was granted all eleven `fr:idc:*` families
while its config requested four. `aic ctx scopes` shows both, and
`--add` edits only the local list, refusing a scope the tenant has not granted.
The agent rebuilds its cached clients when `config.toml` changes, so the next
token carries the scope without a restart.

### Narrowing `scope` on the JWT-bearer grant (verified 2026-11-14)

The token request's `scope` may be a subset of the list this install already
asks for. Measured with the service-account JWT-bearer grant. The token
response's `scope` string and `GET /am/oauth2/realms/root/tokeninfo` `scope`
were the same list:

| Requested `scope`        | Result                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `fr:am:*`                | 200. Both surfaces were exactly `fr:am:*`                                                  |
| `fr:idc:esv:* fr:am:*`   | 200. Both surfaces were exactly those two, in that order                                   |
| `fr:am:* fr:zzemu:r3n:*` | **400** `invalid_scope`, `Unsupported scope for service account: fr:zzemu:r3n:*`. No token |
| `fr:zzemu:r3n:*`         | the same 400. The unknown scope is not dropped                                             |

`aic whoami --scope` mints that narrowed token for the one call and does not
cache it in place of the normal token. `--json` `scopes` is the token
response's list. The flag refuses a scope this install does not already
request (`aic ctx scopes` shows that list). A scope the service account does
not hold still fails the whole grant, as the table shows.

### Other `fr:idc:*` scopes a service account can hold

A service account can be granted considerably more than we ask for. These were
granted to an SA and **confirmed present in the minted token** via
`GET /am/oauth2/realms/root/tokeninfo` (2026-06-24, during the `/keys`
investigation in [08-logs.md](08-logs.md)):

`analytics`, `telemetry`, `dataset`, `certificate`, `content-security-policy`,
`custom-domain`, `promotion`, `release`, `sso-cookie`, `cookie-domain`, `esv` —
each as `fr:idc:<name>:*`.

Two caveats, both important before you reach for one:

- **Holding a scope is not the same as it granting anything.** All that was
  established is that the SA can carry them. What each authorises has not been
  exercised, and the probe that granted them was proving a _negative_ — the log
  `/keys` API stayed 403 with every one of them held, because it is gated to a
  scope no service account can have.
- **The count does not reconcile.** Both [08-logs.md](08-logs.md) and
  [99-quirks-and-open-questions.md](99-quirks-and-open-questions.md) say "all 13
  `fr:idc:*` scopes" but only ever name the 11 above. Either two were granted
  and not written down, or 13 is wrong. Unresolved as of 2026-08-07 —
  re-enumerate from the console's service-account scope picker before relying on
  the number.

Log API uses a **separate** `x-api-key`/`x-api-secret` pair generated in the
admin console — not a bearer token. See [08-logs.md](08-logs.md).

## Object shapes

The JWK in `.envrc` has the standard RSA private fields: `kty=RSA`, `e`, `n`,
`d`, `p`, `q`, `dp`, `dq`, `qi`. Convert to PKCS#8 PEM for signing libraries
that need PEM (most do); `josekit` accepts JWK directly.

## Examples

```bash
# Sign JWT (Python, using pyjwt + cryptography):
import jwt, json, time, uuid
claims = {
    "iss": SA_ID, "sub": SA_ID,
    "aud": f"{TENANT}/am/oauth2/access_token",
    "exp": int(time.time()) + 180,
    "jti": str(uuid.uuid4()),
}
assertion = jwt.encode(claims, pem, algorithm="RS256")
```

```bash
# Exchange for bearer token:
curl -sS "$TENANT_BASE_URL/am/oauth2/access_token" \
  -d client_id=service-account \
  -d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer \
  -d assertion="$ASSERTION" \
  --data-urlencode "scope=fr:am:* fr:idm:* fr:idc:esv:* fr:idc:cookie-domain:*"
```

## Quirks

- **`aud` must match the actual POST URL.** Mismatch → 400.
- **Use `exp` ≤180s.** That is our convention, not a measured limit, for this
  root-realm service-account flow. The realm-level user flow was measured
  2026-10-22 and accepts `exp` up to one day ahead, with ~300s of skew and no
  `jti` replay check ([17](17-jwt-bearer-user-tokens.md#assertion-validation--lifetime-and-replay)).
  The service-account endpoint was not probed and may differ.
- **Realm-prefixed token paths (`/am/oauth2/realms/root/access_token`)** also
  exist, but the root form `/am/oauth2/access_token` is the documented and
  observed-working one. Don't use the realm-prefixed form.
- **`client_id=service-account`** is a fixed string, not the service account
  UUID. The UUID goes in `iss`/`sub`.
- **Never persist tokens to disk.** In-memory cache only. The verify script
  writes `.token-cache` for the dev sandbox; that file is gitignored.

## Verified against

- Tenant: `<your-tenant>.forgeblocks.com`
- Date: 2026-05-17
- Calls: `POST /am/oauth2/access_token` (200 OK, 898s TTL).
- Date: 2026-08-06 (principal resolution, SA bearer only)
- Calls: `GET /am/json/realms/root/users/{id}` for six principals taken from
  alpha `scripts.lastModifiedBy` — four humans, two service accounts (200 each);
  `GET /am/oauth2/realms/root/userinfo` and `/tokeninfo` with the SA bearer
  (200, SA UUID as `sub`/`subname`); `GET /openidm/managed/svcacct/{sa_id}`
  (200) and `GET /openidm/managed/teammember/{sa_id}` (403).
- Date: 2026-08-13 (service-account deletion, SA bearer only)
- Calls: `DELETE /openidm/managed/svcacct/00000000-0000-0000-0000-000000000000`
  → **403** (nonexistent id chosen deliberately: a 403 there is the access layer
  refusing the method, and no object could have been destroyed by the probe);
  `DELETE /am/json/realms/root/realms/alpha/realm-config/agents/TrustedJwtIssuer/aic-probe-does-not-exist`
  → **404** `{"code":404,"reason":"Not Found"}`, the same probe shape showing
  permission passes on the issuer route. Both on the SA bearer from
  `aic whoami --token`. Self-deletion of a **live** SA was not probed: the only
  discriminating call destroys the credential the project runs on.

## Resolving the onboarding admin's username (verified 2026-06-25)

To name onboarding-created credentials after the human who onboarded (not a
generic alias), resolve the admin user from the `idmAdminClient` bearer that
`session_to_bearer` already mints (scope `openid fr:idm:*`):

1. `GET /am/oauth2/realms/root/userinfo` (Bearer) → `{ "sub": "<uuid>", ... }`.
   This client returns **only `sub`/`subname`** — `profile`/`email` (and
   `fr:am:*`) scopes are **rejected** with `invalid_scope`, so userinfo never
   carries a readable name. The `sub` is the admin's user UUID.
2. `GET /openidm/managed/teammember/{sub}` (Bearer) →
   `{ "userName": "dsbalmain@agiledigital.com.au", "mail": ..., "cn": ... }`.
   **AIC tenant admins are IDM `managed/teammember` objects**, and this read
   works with the admin bearer's `fr:idm:*` scope — no SA, no `fr:am:*`, and it
   works _before_ any SA exists, so it can name the SA too.

Both calls succeed on every onboarding path (cookie / userpass / log-only) since
all hold the admin bearer. Use `userName` (fall back to `mail`); on any failure
fall back to a non-identifying name — never block onboarding on it.

Note: the `who-changed` reference script resolves principals via
`GET /am/json/realms/root/users/{id}`
(`Accept-API-Version: protocol=2.1,resource=3.0`), but that AM path needs an
**`fr:am:*` SA token** (the admin `fr:idm:*` bearer gets **401** there) — the
`teammember` route above is preferred because it needs nothing extra.

## Resolving any principal, and telling a human from an SA (verified 2026-08-06)

Audit-ish fields (`lastModifiedBy`, `createdBy` on scripts; `payload.userId` in
am-access logs) hold a DN, not a name:

```
id=a0000001-0000-4000-8000-000000000001,ou=user,ou=am-config
```

Extract the `id=` segment and `GET /am/json/realms/root/users/{id}` with
`Accept-API-Version: protocol=2.1,resource=3.0`. **This works with our own SA
bearer** — no admin session. Two distinct shapes come back:

| Principal                | `username`       | `mail`    | `cn`                                                |
| ------------------------ | ---------------- | --------- | --------------------------------------------------- |
| **Human** (tenant admin) | the real email   | populated | the email, doubled                                  |
| **Service account**      | the UUID, echoed | `null`    | the SA's name, e.g. `DaveBalmain-fr-config-manager` |

So the discriminator is **`username == _id` → service account**, and its
readable name is `cn`. A human's readable name is `username`/`mail`.

Consequences:

- A change made with SA credentials traces back to the **service account's
  name**, not to whoever was holding the JWK. On a tenant where each person has
  their own SA this is a good proxy for a person; it is a naming convention, not
  an identity. Observed on the sandbox: `DaveBalmain-fr-config-manager`
  (person), `Frodo-SA-1735012367301` (tool, no person in the name at all).
- The **token itself carries no operator identity**.
  `GET /am/oauth2/realms/root/userinfo` and `/tokeninfo` with an SA bearer
  return the SA's UUID as both `sub` and `subname`, `username: null`,
  `client_id: service-account`. Don't reach for `userinfo` to find out who is
  running `aic` — it structurally cannot say.
- The SA can also read its own IDM record:
  `GET /openidm/managed/svcacct/{sa_id}` (200) returns `name`, `scopes`,
  `accountStatus`. The same SA gets **403** on `managed/teammember/{id}`, so the
  teammember route really is admin-bearer-only.
- `dsameuser` and `amadmin` also appear as principals on stock content. Neither
  resolves to a person; treat them as "the platform".

## Deleting a service account (verified 2026-08-13)

**A service-account bearer cannot delete a service account.**
`DELETE /openidm/managed/svcacct/{id}` returns **403**, and it does so for an id
that does not exist — so the refusal comes from the access layer before any
object lookup, not from the object being someone else's. Read-your-own
(`GET /openidm/managed/svcacct/{sa_id}` → 200, above) is a narrow exception and
does not extend to writes.

Consequence for tenant offboarding: removing an SA is **admin-bearer work**, the
same plane as `/keys` (`docs/api/08-logs.md`) — mint one via the
`idmAdminClient` PKCE flow `session_to_bearer` uses, or delete it in the
console. `aic ctx rm` therefore reports the `sa_id` for console cleanup rather
than deleting the account itself; only the local private JWK is in its reach.

By contrast a Trusted JWT Issuer **is** deletable on the SA bearer:
`DELETE /am/json{realm-path}/realm-config/agents/TrustedJwtIssuer/{id}` on a
nonexistent id returns **404**, so permission passes and only the object was
missing (`docs/api/17-jwt-bearer-user-tokens.md` has the successful-delete row).

## Source citations

- frodo-lib: `src/ops/OAuth2OidcOps.ts` (`accessTokenRfc7523AuthZGrant`),
  `src/api/OAuth2OIDCApi.ts`, `src/ops/JoseOps.ts`.
- fr-config-manager: `packages/fr-config-common/src/authenticate.js`.
- Ping docs:
  <https://docs.pingidentity.com/pingoneaic/latest/developer-docs/authenticate-to-rest-api-with-access-token.html>

## Open questions

- None. Verified end-to-end.
