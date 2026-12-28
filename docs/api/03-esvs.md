# 03 — ESVs (Environment Secrets & Variables)

Implemented in: `src/esv/`

## Purpose

ESVs are the AIC-native way to inject environment-specific config (URLs,
credentials, feature flags) into your tenant. Variables are mutable scalars;
secrets are versioned, encrypted-at-rest values. After changing any ESV that
the runtime has already loaded, you must trigger a tenant restart for the new
value to take effect. Feature 1 of pingone-aic-manager ("edit and apply ESVs") is built
entirely on this API.

## Authentication

Service-account bearer. Scopes: `fr:idc:esv:*` (or finer-grained
`fr:idc:esv:read` / `fr:idc:esv:update` / `fr:idc:esv:restart`).

## Endpoints

### Variables (tenant-global, **no realm in path**)

| Op              | Method   | Path                                                 | Notes                                                                          |
| --------------- | -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------ |
| List            | `GET`    | `/environment/variables`                             | Paged; returns `result`, `pagedResultsCookie`.                                 |
| List pending    | `GET`    | `/environment/variables?_onlyPending=true`           | Variables Ping says need restart/apply.                                        |
| Read            | `GET`    | `/environment/variables/{id}`                        | `id` is the `esv-…` ID, not the human name.                                    |
| Upsert          | `PUT`    | `/environment/variables/{id}`                        | Body: `{ "valueBase64": "…", "expressionType": "string", "description": "…" }` |
| Set description | `POST`   | `/environment/variables/{id}?_action=setDescription` | Body: `{ "description": "…" }`                                                 |
| Delete          | `DELETE` | `/environment/variables/{id}`                        | Permanent.                                                                     |
| Count pending   | `GET`    | `/environment/count?_onlyPending=true`               | Returns counts by resource type, e.g. `{ "variables": 1, "secrets": 0 }`.      |

### Secrets

Verified live 2026-05-30 (full create/version/status/delete lifecycle on
throwaway `esv-aicedit-sec*` secrets). Several earlier (library-transcribed)
claims in this table were **wrong** — corrected below.

| Op                    | Method   | Path                                                          | Notes                                                                                                                                                                                                           |
| --------------------- | -------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List                  | `GET`    | `/environment/secrets`                                        | `{ "result": [...] }` wrapper. Includes `activeVersion`, `loadedVersion`.                                                                                                                                       |
| List pending          | `GET`    | `/environment/secrets?_onlyPending=true`                      | Secrets whose `activeVersion != loadedVersion` AND `useInPlaceholders=true`.                                                                                                                                    |
| Read                  | `GET`    | `/environment/secrets/{id}`                                   | Metadata only — values never returned.                                                                                                                                                                          |
| **Create**            | `PUT`    | `/environment/secrets/{id}`                                   | **Create-only, NOT upsert.** PUT on an existing id → `400 "Failed to create secret, the secret already exists"`. Body **requires** `encoding`, `useInPlaceholders`, `valueBase64` (and optional `description`). |
| Set description       | `POST`   | `/environment/secrets/{id}?_action=setDescription`            | Body `{ "description": "…" }` → **`200` with an EMPTY body** (does NOT echo the object — earlier claim was wrong, corrected 2026-05-31). **Only action allowed** on a secret.                                   |
| Delete (all versions) | `DELETE` | `/environment/secrets/{id}`                                   | Permanent; removes the whole secret.                                                                                                                                                                            |
| List versions         | `GET`    | `/environment/secrets/{id}/versions`                          | Returns a **bare JSON array** (no `result` wrapper), newest-first.                                                                                                                                              |
| Create new version    | `POST`   | `/environment/secrets/{id}/versions?_action=create`           | Body `{ "valueBase64": "…" }`. Returns the new version object. New version is auto-`ENABLED` and becomes `activeVersion`.                                                                                       |
| Set version status    | `POST`   | `/environment/secrets/{id}/versions/{v}?_action=changestatus` | Body `{ "status": "ENABLED"\|"DISABLED" }` only — **`DESTROYED` is rejected here**. Cannot disable the latest (highest) version → `400 "Cannot disable latest secret version"`.                                 |
| Destroy version       | `DELETE` | `/environment/secrets/{id}/versions/{v}`                      | Sets the version's `status` to `DESTROYED` (irreversible). The version **stays in the list** as `DESTROYED`; it is not removed.                                                                                 |

**There is no API to change `encoding` or `useInPlaceholders` after creation**
— PUT is create-only and `setDescription` is the only action. Both are
effectively immutable post-create; to change them, delete and recreate.

### Startup / restart

| Op              | Method | Path                                   | Notes                                              |
| --------------- | ------ | -------------------------------------- | -------------------------------------------------- |
| Check status    | `GET`  | `/environment/startup`                 | Returns `{"restartStatus":"ready"\|"restarting"}`. |
| Trigger restart | `POST` | `/environment/startup?_action=restart` | Returns `{"restartStatus":"restarting"}`.          |

**Always** `GET /environment/startup` first and abort if status is not `ready`.

A restart's timeline, measured on the sandbox 2026-10-28 (`aic esv apply
--wait` is built on it). The first `GET /environment/startup` after the `POST`
already answered `restarting`, so a waiter can require one `restarting` read
before it accepts `ready`, which is also the state a restart starts from. Three
restarts took **213 s**, **230 s** and **184 s** to read `ready` again. A pending variable
stayed in `?_onlyPending=true` throughout the restart and was gone once it read
`ready`. One status read mid-restart answered `500 Internal Server Error`; the
next succeeded.

## Object shapes (verified from sandbox)

### Variable (list & single)

```json
{
  "_id": "esv-e000000001-tenanturl",
  "description": "Script variable TENANT_URL in file …",
  "expressionType": "string",
  "lastChangeDate": "2024-07-29T02:15:58.519991Z",
  "lastChangedBy": "<user@example.com>",
  "loaded": true,
  "valueBase64": "aHR0cHM6Ly9hcHAuZXhhbXBsZS5jb20="
}
```

- **No `_rev` field.** Conflict detection must be content-based.
- `loaded` is `true` once the runtime has picked it up (i.e. since the last restart).
- `expressionType` ∈ `string | array | bool | int | number | object | list | keyvaluelist | base64encodedinlined`.

### Secret (list & single — value never returned)

```json
{
  "_id": "esv-e000000003-datahmacsigningkey",
  "activeVersion": "2",
  "loadedVersion": "2",
  "encoding": "generic",
  "useInPlaceholders": true,
  "description": "Configuration parameter /data/hmacSigningKey in file …",
  "lastChangeDate": "2024-06-27T01:05:06.682326Z",
  "lastChangedBy": "<user@example.com>",
  "loaded": true
}
```

- `encoding` ∈ `generic | pem | base64hmac | base64aes`. Set at create; immutable.
  - `generic` — any bytes; `valueBase64` = base64(raw value).
  - `pem` — decoded bytes must be a valid PEM document; invalid → `500 "Failed to create secret"`.
  - `base64hmac` / `base64aes` — **double-encoded**: the value is itself a
    base64-encoded key string, so `valueBase64` = base64(base64-key-string).
    The inner content must be valid base64 (and a valid AES key length for aes);
    invalid → `500 "Failed to create secret"`.
- `useInPlaceholders` — **required on create** (no server default; omitting it →
  `400 … property "useInPlaceholders" is missing`). When `true`, the secret is
  referenceable as `&{esv.secret-id}` and a new active version stays `loaded:false`
  until a restart (it counts toward the pending/apply gate). When `false`, the
  secret is `loaded:true` immediately on create/new-version and **never appears
  pending** — no restart needed. (Confirmed: a `useInPlaceholders:false` create
  did not bump `/environment/count?_onlyPending=true`.)
- `activeVersion` = the highest-numbered `ENABLED` version (auto-updates as
  versions are added/enabled). The runtime picks this up at next restart.
- `loadedVersion` = the version currently in memory; `""` when nothing is loaded yet.
- If `useInPlaceholders=true` and `activeVersion != loadedVersion`, a restart is pending.

### A `pem` secret can carry a key pair, and that is how AM gets a signing key

`encoding: pem` accepts a **concatenated private key and certificate** —
`cat key.pem cert.pem` — not just a certificate. That is the shape an AM secret
label expects for a signing or encryption purpose, so an ESV secret plus one
secret mapping is how a SAML2 entity gets a signing key on AIC
(`docs/api/15-secret-mappings.md`, and the procedure in `docs/api/06-saml.md`).

Two consequences that only show up in that use:

- **Create it with `useInPlaceholders: false`.** A key consumed through the
  secret store is never substituted into config, so it does not need the
  placeholder machinery — and a `false` secret is `loaded: true` on creation,
  which makes the whole operation restart-free. With placeholders on you get
  `loaded: false`, `loadedVersion: ""` and a pending restart for no benefit.
- **Every ENABLED version is live at once, not just `activeVersion`.** AM
  publishes a certificate for each ENABLED version of the mapped secret — the
  measured case put **two** `<KeyDescriptor use="signing">` elements in exported
  SAML metadata, newest first — which is what makes a key rollover possible.
  `disable` a version and its certificate stops being published within seconds.
  So `activeVersion` is "the one AM prefers", not "the only one that counts".

### Secret version

Versions list is a bare array, newest-first. **No `_id` field** (the earlier
doc claim was wrong). Fields:

```json
{
  "version": "3",
  "createDate": "2026-05-30T05:48:30.490094Z",
  "loaded": false,
  "status": "ENABLED" // ENABLED | DISABLED | DESTROYED
}
```

- Multiple versions can be `ENABLED` at once (observed v1 and v2 both ENABLED on
  a real secret). Scripts resolve `&{esv.id}` to the latest active version; an
  OAuth2 client secret matches against _any_ ENABLED version.
- Status transitions: `ENABLED`↔`DISABLED` via `changestatus`; `DESTROYED` only
  via `DELETE` on the version (one-way). The latest version can't be disabled.

## ID convention

ESV IDs follow the pattern `esv-{10-hex-hash}-{lowercased-name}`. The hash
appears to be derived from the source file path (config location that originally
referenced the value). When **creating** a new ESV, the caller chooses the full
ID — pick something descriptive like `esv-custom-myvarname`.

**The id is enforced.** Verified 2026-08-15: `PUT /environment/variables/Terraform_esv-oauthloop-probe`
returned `400` with
`parameter "variableId" in path has an error: string doesn't match the regular expression "^esv-[a-z0-9_-]{1,124}$"`.
`PUT …/esv-terraform-oauthloop-probe` with the same body returned 200
(`loaded: false`). Prefixes must be inserted _after_ `esv-` and lowercased.

## List paging

`_pageSize` has a hard max of **100**. `_pageSize=1000` returns
`400 parameter "_pageSize" in query has an error: number must be at most 100`.
`_pageSize=100` on this tenant still returned more than the requested size (129
variables in the 2026-08-17 recheck) in one page (`pagedResultsCookie` empty).
Treat `_pageSize` as a request, not a client-side result cap, and follow the
cookie when it is present.

**The variable list is slow, and nothing in the query makes it faster.** With
155 variables it took 9 to 25 s over eight reads on 2026-12-29, roughly 60 to
160 ms per variable. `_pageSize=10`, `_pagedResultsOffset=10` and `_fields=_id`
each returned all 155 variables with every field, in the same range of times.
`?_onlyPending=true` answered in 0.4 s (none pending), and the list of 124
secrets in 0.25 s. So read the list once, and don't make anything else wait for
it.

## Examples

```bash
# List variables (100 is the maximum request; the server may return more)
$SCRIPTS/verify-endpoint.sh "/environment/variables?_pageSize=100"

# Read one
$SCRIPTS/verify-endpoint.sh "/environment/variables/esv-e000000001-tenanturl"

# Create / update (curl skeleton)
curl -X PUT "$TENANT_BASE_URL/environment/variables/esv-custom-greeting" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"valueBase64":"aGVsbG8=","expressionType":"string","description":"demo"}'

# Restart status / restart
$SCRIPTS/verify-endpoint.sh "/environment/startup"
$SCRIPTS/verify-endpoint.sh "/environment/startup?_action=restart" -X POST
```

## Quirks

- **Values are base64-encoded** in `valueBase64`, even for plain strings. Decode
  for display; encode for write.
- **Variables have no `_rev`** — conflict detection requires `lastChangeDate`
  comparison or content equality before push.
- **Secret values are write-only.** Once set, the API never returns the
  plaintext. To "see" a secret, expose it via a journey or test client.
- **Versioning is secret-only.** Variables are single-value (no version history).
- **`useInPlaceholders`** makes a secret referenceable as `&{esv.secret-id}`.
  It is **required on create** (no default) and there is **no API to change it
  afterwards**. `false` ⇒ loaded immediately, never gates a restart.
- **Secret `PUT` is create-only.** Unlike variables (where PUT is an upsert),
  re-`PUT`ting an existing secret id fails. Change a secret's value by adding a
  new **version** (`POST …/versions?_action=create`), not by PUT.
- **`changestatus` only does ENABLED/DISABLED.** Destroying a version is a
  separate `DELETE …/versions/{v}` and is irreversible; the destroyed version
  stays listed with `status:"DESTROYED"`. The latest version cannot be disabled.
- **Restart is tenant-wide** and takes a few minutes; the UI shows live progress.
  All in-flight sessions survive but new operations get the refreshed values.
- **Deletes are not reported as pending variables.** Verified 2026-05-29:
  deleting `esv-test2` returned the previous body, subsequent `GET` returned
  404, and both `/environment/variables?_onlyPending=true` and
  `/environment/count?_onlyPending=true` reported zero pending variables.
  Recreating the same body returned `loaded=false` and the pending endpoints
  reported `esv-test2`.
- **A create/update is reported pending; a delete cancels it.** Verified
  2026-05-30: creating `esv-aicedit-deltest` returned `loaded=false` and bumped
  `/environment/count?_onlyPending=true` from `variables:1` to `variables:2`.
  Deleting it (while still `loaded=false`, i.e. never applied) returned the
  body, `GET` then 404'd, and the count dropped back to `variables:1` with the
  id absent from `?_onlyPending=true`. So deleting a not-yet-applied create
  simply removes its pending entry.
- **Decision: pingone-aic-manager treats deletes as immediate (no apply gate).** Ping's
  pending/count endpoints structurally cannot report a delete (the row is gone),
  and Ping's own tooling never prompts a restart after a delete, so we match it:
  delete tombstones are _not_ counted toward `pending_count` / the `^S` restart
  gate. They remain visible as red `!` ghost rows only as a local undo
  affordance (TTL `DELETE_TOMBSTONE_TTL`, 300s), independent of apply state. The
  management API gives no way to observe whether the running tenant still serves
  a deleted-but-previously-loaded value, so this is a deliberate product choice,
  not a measured fact.
- **You cannot rename an ESV.** The `_id` is the identifier; to "rename", create
  a new one and delete the old.
- **`expressionType` is "immutable" via `PUT` only.** An in-place `PUT` that
  changes `expressionType` is rejected with `400 {"message":"Changing the type
of an existing variable is not permitted"}`. **However**, a `DELETE` followed
  by an immediate `PUT` with the new type works, with no restart required
  between the two — verified on the sandbox 2026-05-26 (string → int round-trip
  via `esv-aicedit-typetest`, response 200 both times). pingone-aic-manager takes this
  path automatically when a save changes the type.

## Verified against

- 2026-12-29, sandbox: `GET /environment/variables`, plain and with
  `_pageSize=10`, `_pageSize=10&_pagedResultsOffset=10` and `_fields=_id` → 200
  with all 155 variables each time; `?_onlyPending=true` → 200, none.
- 2026-10-28, sandbox: `POST /environment/startup?_action=restart` twice, with
  `GET /environment/startup` and the two `?_onlyPending=true` lists polled
  every 5–10 s until `ready` (timeline above).
- Tenant: `<your-tenant>.forgeblocks.com`
- Date: 2026-08-17
- Calls: `GET /environment/variables?_pageSize=1000` → 400 (max 100);
  `GET /environment/variables?_pageSize=100` → 200, 129 variables, no cookie
  (rechecked 2026-08-17; the 2026-08-15 run returned 128);
  `PUT …/Terraform_esv-oauthloop-probe` → 400 id regex;
  `PUT …/esv-terraform-oauthloop-probe` → 200, `loaded:false`, pending
  `variables:1`; `DELETE` of that probe → 200 and pending back to 0.
  A later create of `esv-terraform-test11` (copy of `esv-test11`; the
  provider prefix is lowercased and `_` becomes `-`) also returned
  `loaded:false` with the original still `loaded:true`. The tenant was
  **not** restarted (`GET /environment/startup` stayed `ready`).
- Date: 2026-05-26 (variables); 2026-05-30 (full secrets lifecycle);
  2026-05-31 (`setDescription` returns empty `200`)
- Calls: `GET /environment/variables`, `GET /environment/variables/{id}`,
  `GET /environment/secrets`, `GET /environment/startup`. All 200 OK.
- Secrets lifecycle (2026-05-30), throwaway `esv-aicedit-sec*`, all cleaned up:
  - Create requires `useInPlaceholders` (omitted → 400). PUT on existing → 400
    "already exists" (create-only).
  - New version via `POST …/versions?_action=create` → auto-ENABLED, bumps
    `activeVersion`. Versions list is a bare array, no `_id`.
  - `changestatus DISABLED` on latest → 400; on non-latest → 200. `DESTROYED`
    via changestatus → 400; via `DELETE …/versions/{v}` → 200, leaves status
    DESTROYED.
  - `useInPlaceholders:true` create → `loaded:false`, `secrets:1` pending;
    `useInPlaceholders:false` create → `loaded:true`, not pending.
  - Encodings: `generic`/`base64aes` (valid 16-byte key) → 200; `pem` (valid
    cert) → 200; `pem`/`base64hmac` with invalid content → 500.
- `setDescription` (2026-05-31, on throwaway `esv-secret-test1`): `POST
…?_action=setDescription` with `{"description":"…"}` → **`200` with a
  zero-byte body**. The earlier "echoes object" claim was wrong. A strict
  JSON-decode of the success body therefore fails ("error decoding response
  body"); `AicClient::check_response` now maps an empty `200` to JSON null.
- Type-change round-trip on `/environment/variables/{id}`:
  `PUT (string → int)` → 400 "Changing the type ... not permitted";
  `DELETE` → 200; subsequent `PUT (int)` → 200; `DELETE` → 200. No restart
  between the delete and recreate.
- Negative: `GET /environment/esv` → 404. (Ping docs' "ESV aggregate" path
  doesn't exist on AIC.)
- **2026-09-16, sandbox, `pem` key pair (throwaway, deleted):**
  `aic esv secret create … --encoding pem --no-placeholders` with a value of
  `cat key.pem cert.pem` (RSA-2048 self-signed, `openssl req -x509`) → created,
  and `GET /environment/secrets/{id}` immediately read `loaded: true`,
  `loadedVersion: "1"`. `add-version` with a second key pair → `activeVersion`
  and `loadedVersion` both `2`, with version 1 still ENABLED. A control secret
  created the same minute **with** placeholders read `loaded: false`,
  `loadedVersion: ""`. `GET /environment/startup` stayed `ready` throughout; the
  tenant was not restarted. Downstream effect (both certificates published in
  SAML metadata, and the 4–5 s propagation) is in `docs/api/06-saml.md`.

## Source citations

- frodo-lib: `src/api/cloud/VariablesApi.ts`, `src/api/cloud/SecretsApi.ts`,
  `src/api/cloud/StartupApi.ts`.
- fr-config-manager: `packages/fr-config-pull/src/scripts/{variables,secrets}.js`,
  `packages/fr-config-push/src/scripts/update-secrets.js`.
- Ping docs: <https://docs.pingidentity.com/pingoneaic/latest/tenants/esvs-manage-api.html>

## Open questions

- Rate limits on `_action=restart` — is there a cool-down? Probably yes;
  capture the 429 response shape when we hit it.

The `esv-` prefix question is resolved: the path parameter is validated
against `^esv-[a-z0-9_-]{1,124}$`. See ID convention above.
