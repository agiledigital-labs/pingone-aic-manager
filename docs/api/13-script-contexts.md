# AM script contexts endpoint (binding metadata)

Implemented in: `src/scripts/templates/`

Verified against the sandbox tenant 2026-06-04.

The AM script editor populates its per-context IntelliSense from a **contexts**
endpoint that returns the authoritative binding surface (every binding, its
methods with named params + types + overloads, and the Java allow-list) for a
script context.

## Endpoint

```
GET /am/json/{realm}/contexts/{CONTEXT_ID}
Accept-API-Version: protocol=2.0,resource=1.0
```

- Both the short realm form (`/am/json/alpha/contexts/…`) and the canonical
  (`/am/json/realms/root/realms/alpha/contexts/…`) return `200` here — unlike
  the scripts endpoint, the short form is NOT rejected.
- **Read by id only.** The collection cannot be listed: a bare `GET …/contexts`
  → `400 "The resource collection cannot be read"`, `?_queryFilter=true` →
  `501`, and `?_action=…` → `501`. So context ids must be known up front (we
  keep the list in `src/aic/script/am.rs::base_slug`).

### Response shape

```jsonc
{
  "_id": "SCRIPTED_DECISION_NODE",
  "bindings": [
    { "name": "logger", "javaScriptType": "object",
      "javaClass": "…ScriptedLoggerWrapper",
      "elements": [ { "elementType": "method", "name": "info",
        "parameters": [ {"name":"format","javaScriptType":"string"}, … ],
        "returnType": "void" }, … ] },
    …
  ],
  "evaluatorVersions": { "JAVASCRIPT": ["2.0"] },
  "allowLists": [ "org.forgerock.json.JsonValue", … ]
}
```

`javaScriptType` is one of
`string | number | boolean | object | array | unknown | void`. `elements` are
`method` or `field` (fields nest their own `elements`, e.g.
`utils.crypto.subtle`).

## Key behaviour: metadata only exists for next-gen contexts

A context exposes binding metadata **only once it supports next-generation
(`evaluatorVersion 2.0`)**. Legacy-only contexts return an empty `bindings`
array and `evaluatorVersions: {"JAVASCRIPT":["1.0"],"GROOVY":["1.0"]}`. So the
endpoint is a precise, no-probing source of types for every context **as it gets
upgraded** — but can't help legacy-only contexts yet.

## Contexts probed 2026-06-04

Next-gen (binding metadata captured under `docs/api/bindings/`):

`SCRIPTED_DECISION_NODE` was re-exported on 2026-09-29 (25 → 27 bindings; the
delta is in `12-script-bindings-matrix.md`, open question 4).
`SOCIAL_PROVIDER_HANDLER_NODE` was re-exported on 2027-01-01 (17 → 20:
`cacheManager`, `emailService`, `systemEnv`). The other rows are still the
2026-06-04 captures. Runtime behaviour of `SAML2_NAMEID_MAPPER` was
measured on 2026-11-14 (`12-script-bindings-matrix.md`); that row's artifact
was not re-exported.

| Context                                   | bindings | artifact                              |
| ----------------------------------------- | -------- | ------------------------------------- |
| `SCRIPTED_DECISION_NODE`                  | 27       | `scripted-decision-next.json`         |
| `DEVICE_MATCH_NODE`                       | 25       | `device-match-next.json`              |
| `OIDC_CLAIMS_NEXT_GEN`                    | 18       | `oidc-claims-next.json`               |
| `SOCIAL_PROVIDER_HANDLER_NODE`            | 20       | `social-provider-handler-next.json`   |
| `SAML2_NAMEID_MAPPER`                     | 16       | `saml2-nameid-mapper-next.json`       |
| `OAUTH2_DYNAMIC_CLIENT_REGISTRATION`      | 15       | `oauth2-dcr-next.json`                |
| `SAML2_SP_ACCOUNT_MAPPER`                 | 14       | `saml2-sp-account-mapper-next.json`   |
| `PINGONE_VERIFY_COMPLETION_DECISION_NODE` | 14       | `pingone-verify-completion-next.json` |
| `LIBRARY`                                 | 11       | `library-next.json`                   |

Added 2026-07-29 — the whole next-gen OAuth2 family. Every one returned
`evaluatorVersions: {"JAVASCRIPT":["2.0"]}`:

| Context                                            | bindings | artifact                          | context-specific bindings (shared next-gen set omitted)                                                                                                             |
| -------------------------------------------------- | -------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN`        | 18       | `oauth2-atm-next.json`            | `accessToken`, `identity`, `scopes`, `requestProperties`, `clientProperties`, `emailService`                                                                        |
| `OAUTH2_VALIDATE_SCOPE_NEXT_GEN`                   | 21       | `oauth2-validate-scope-next.json` | `scopeValidatorHelper`, `availableScopes`, `requestedScopes`, `allowedScopes`, `defaultScopes`, `identity`, `requestProperties`, `clientProperties`, `emailService` |
| `OAUTH2_MAY_ACT_NEXT_GEN`                          | 18       | `oauth2-may-act-next.json`        | `token`, `identity`, `scopes`, `requestProperties`, `clientProperties`, `emailService`                                                                              |
| `OAUTH2_EVALUATE_SCOPE_NEXT_GEN`                   | 17       | `oauth2-evaluate-scope-next.json` | `accessToken`, `identity`, `requestProperties`, `clientProperties`, `emailService`                                                                                  |
| `OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER_NEXT_GEN` | 16       | `oauth2-authz-data-next.json`     | `identity`, `requestProperties`, `clientProperties`, `emailService`                                                                                                 |
| `OAUTH2_SCRIPTED_JWT_ISSUER_NEXT_GEN`              | 15       | `oauth2-jwt-issuer-next.json`     | `issuer`, `idRepository`, `emailService`                                                                                                                            |

The shared next-gen set every one of them carries: `httpClient`, `logger`,
`openidm`, `secrets`, `utils`, `policy`, `jwtAssertion`, `jwtValidator`,
`systemEnv`, `scriptName`, `realm`, `cookieName`.

Cross-context shape facts (worth knowing before hand-writing types):

- `accessToken` is **byte-identical** in token mod and evaluate-scope — the full
  `AccessTokenScriptWrapper` surface (`setField`/`setFields`/`getField`,
  `addExtraData`/`addExtraJsonData`, scope/claims/act/mayAct, the `remove*`
  family; 64 members).
- `identity` is byte-identical across the five contexts that have it (7 members,
  `ScriptedIdentityScriptWrapper`), and matches `OIDC_CLAIMS_NEXT_GEN`.
  **Identical shape is not identical usefulness.** In the token-endpoint
  contexts the binding is present and its inner `AMIdentity` is `null`, so the
  first method call throws
  `InternalError: Cannot invoke "…AMIdentity.getName()" because "this.amIdentity"
is null` and takes the whole token request with it. Measured on
  `OAUTH2_VALIDATE_SCOPE_NEXT_GEN` for `client_credentials` and token exchange
  (2026-09-10) and for `password` (2026-08-25,
  [22-token-exchange.md](22-token-exchange.md#identity-is-bound-but-empty-use-requestproperties));
  `authorization_code`, which has a real session, is **unprobed**. Recover the
  resource owner from `requestProperties.requestParams` instead. A binding list
  says which names exist, never that a name is populated on the grant you are
  serving.
- `emailService` (two `send` overloads) is identical in all six and appears
  **only** in the OAuth2 family — not in scripted decision, library, or OIDC
  claims.
- `idRepository` in the JWT-issuer context is a **different, smaller** shape
  than the scripted-decision binding of the same name: `createUser` (2
  overloads) + `getIdentity` only.
- `token` (may-act) is a 5-member subset of the access-token wrapper:
  `getField`, `get`/`set` `Act`/`MayAct`. That list is what next-gen binds
  at runtime too (`setField` and `toString` are absent). Legacy's `token`
  is a `StatelessAccessToken` with a much larger method list
  (2026-11-10, `docs/api/12`).

Library `require()` is runtime-verified for token mod, validate scope, evaluate
scope and may-act (see `docs/api/12-script-bindings-matrix.md`). Two caveats
that metadata alone does not reveal:

- **Having binding metadata does not mean the context is usable.**
  `OAUTH2_SCRIPTED_JWT_ISSUER_NEXT_GEN` reports 15 bindings, but nothing in AIC
  references a scripted-JWT-issuer script — not the OAuth2 provider service, not
  the client override block, not the `TrustedJwtIssuer` agent. It is typed for
  completeness only.
- **Metadata does not tell you the invocation contract.**
  `OAUTH2_VALIDATE_SCOPE_NEXT_GEN` scripts must declare named entry-point
  functions (`validateAccessTokenScope`, …); a top-level body fails the token
  request even though the same bindings are present. Details and the exact error
  are in `docs/api/12-script-bindings-matrix.md`.

`OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER_NEXT_GEN` remains unprobed — it is only
invoked on an authenticated `/oauth2/authorize` request.

Legacy-only (0 bindings; `JAVASCRIPT`+`GROOVY` `1.0`) — note these are the
non-`NEXT_GEN` context ids, and each has a separate `…_NEXT_GEN` sibling that
does carry metadata (`OAUTH2_ACCESS_TOKEN_MODIFICATION` re-checked 2026-07-29:
still 0 bindings / `1.0` only): `OIDC_CLAIMS`,
`OAUTH2_ACCESS_TOKEN_MODIFICATION`, `OAUTH2_MAY_ACT`,
`OAUTH2_SCRIPTED_JWT_ISSUER`, `OAUTH2_VALIDATE_SCOPE`, `OAUTH2_EVALUATE_SCOPE`,
`OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER`, `POLICY_CONDITION`,
`SOCIAL_IDP_PROFILE_TRANSFORMATION`, `CONFIG_PROVIDER_NODE`,
`SAML2_IDP_ADAPTER`, `SAML2_SP_ADAPTER`, `SAML2_IDP_ATTRIBUTE_MAPPER`,
`AUTHENTICATION_TREE_DECISION_NODE` (legacy scripted decision).
"0 bindings" is the descriptor, not the runtime: legacy `OAUTH2_VALIDATE_SCOPE`
binds the three scope sets, `logger`, `realm`, `scriptName` and `systemEnv`
(measured 2026-11-10, `docs/api/99`). Legacy `OAUTH2_MAY_ACT` likewise
binds `token`, `scopes`, `identity`, `requestProperties`, `clientProperties`,
`logger`, `realm`, `scriptName`, `systemEnv` and `session` at runtime; its
`token` is a `StatelessAccessToken`, and `setMayAct` takes a `JsonValue`
(measured 2026-11-10, `docs/api/99`).

Bad ids (`400`): `DEVICE_PROFILE_MATCH_NODE`, `PINGONE_VERIFY_EVALUATION_NODE`.

## The next-gen common binding set

Intersecting the three contexts we type (`SCRIPTED_DECISION_NODE`, `LIBRARY`,
`OIDC_CLAIMS_NEXT_GEN`) gives the bindings every next-gen script has:

`cookieName`, `httpClient`, `jwtAssertion`, `jwtValidator`, `logger`, `openidm`,
`policy`, `realm`, `scriptName`, `secrets`, `utils`.

### Listed bindings vs runtime globals

This metadata is the **editor's binding list**, which is narrower than what's
actually reachable at runtime. Two globals are present at runtime on next-gen
(verified via `typeof` probe — see `docs/api/12`) but are **not** in any
next-gen context's binding list:

- `systemEnv` — present at runtime on both engines; kept in the shared
  `common.d.ts` so next-gen scripts that use it still type-check.
- `JavaImporter` — present at runtime on both engines, but next-gen has no
  configurable Java allow-list (it's fixed; see the `allowLists` array in each
  artifact). Typed only in the legacy overlay to steer next-gen scripts toward
  the documented bindings.

### `allowLists` is not the enforced sandbox boundary (verified 2026-07-30)

Each artifact carries an `allowLists` array, and it does not reliably describe
what a script in that context can construct:

- `SCRIPTED_DECISION_NODE` declares 51 entries; enforcement matches them,
  including the surprising **omission of `java.util.HashMap`** (blocked at
  runtime) alongside the presence of `java.util.HashMap$KeyIterator`.
- `LIBRARY`, `OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN` and
  `OIDC_CLAIMS_NEXT_GEN` each declare only **three** entries — yet a `LIBRARY`
  script constructs `java.util.HashSet` and `java.util.ArrayList` without
  complaint. The declared list is far narrower than the real one.
- `java.lang.Integer` is absent from the decision-node list (which does carry
  `Byte`, `Short`, `Long`, `Float`, `Number`, `Void`) yet
  `new java.lang.Integer(1)` and `java.lang.Integer.valueOf(1)` both work — and
  are the documented fix for `httpClient` rendering whole numbers as `1.0`
  (`docs/api/12`). So absence from the list does not imply blocked, either.

Treat the array as a hint about what is deliberately exposed, and probe before
claiming any `java.*` class is reachable or blocked in a given context. Runtime
results are in `docs/api/12-script-bindings-matrix.md`.

So "not in the binding metadata" ≠ "absent at runtime"; the matrix
(`docs/api/12`) records the runtime-`typeof` results, this file records the
editor's declared surface.
