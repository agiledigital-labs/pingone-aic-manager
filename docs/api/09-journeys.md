# 09 — Journeys (authentication trees)

Implemented in: `src/journey/`

## Purpose

Journeys ("authentication trees") are AM's flow definitions: a graph of nodes
that handle login, registration, MFA, password reset, etc. Not in the initial
feature set, but documented because they reference scripts heavily and we'll
need them for cross-feature integration (e.g. "which journeys use script X").

## Authentication

Service-account bearer. Scope: `fr:am:*`.

## Endpoints

Replace `{realm-path}` with `/realms/root/realms/alpha` (or `bravo`). Always
send `Accept-API-Version: protocol=2.0,resource=1.0`.

### Trees

| Op     | Method   | Path                                                                                           | Notes                                                                                                                            |
| ------ | -------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| List   | `GET`    | `/am/json{realm-path}/realm-config/authentication/authenticationtrees/trees?_queryFilter=true` |                                                                                                                                  |
| Read   | `GET`    | `/am/json{realm-path}/realm-config/authentication/authenticationtrees/trees/{name}`            | `name` is the tree name, not a UUID.                                                                                             |
| Upsert | `PUT`    | `/am/json{realm-path}/realm-config/authentication/authenticationtrees/trees/{name}`            | Plain `PUT` works for create and update; no `If-Match` required. Create returned 201, update returned 200 (verified 2026-06-14). |
| Delete | `DELETE` | `/am/json{realm-path}/realm-config/authentication/authenticationtrees/trees/{name}`            | Returned 200; follow-up `GET` returned 404 (verified 2026-06-14).                                                                |

Deleting a tree also deletes its nodes: after a tree `DELETE`, a `DELETE` of
each of its nodes returned `404` (verified 2026-11-03, a `ScriptedDecisionNode`
and a `SetSuccessUrlNode`). The tree's script survives and needs its own
`DELETE`.

### Nodes (per type)

| Op        | Method | Path                                                                                                      | Notes                                                                                                                            |
| --------- | ------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| List type | `GET`  | `/am/json{realm-path}/realm-config/authentication/authenticationtrees/nodes/{nodeType}?_queryFilter=true` |                                                                                                                                  |
| Read      | `GET`  | `/am/json{realm-path}/realm-config/authentication/authenticationtrees/nodes/{nodeType}/{nodeId}`          |                                                                                                                                  |
| Upsert    | `PUT`  | `/am/json{realm-path}/realm-config/authentication/authenticationtrees/nodes/{nodeType}/{nodeId}`          | Plain `PUT` works for create and update; no `If-Match` required. Create returned 201, update returned 200 (verified 2026-06-14). |

### Page nodes and their children (verified 2026-11-25)

A `PageNode` config lists its children — `nodes: [{_id, nodeType, nodeVersion,
displayName}]` — and each child is an ordinary node object at
`…/authenticationtrees/nodes/<nodeType>/<id>`. **The tree's own `nodes` map does
not list them**, so a reader that walks only the tree sees the page and none of
what it holds. Measured against the sandbox with a throwaway journey (a page of
a username collector, a password collector and a scripted decision node):

- A `PUT` of the page before its children exist is
  `400 Invalid config: Node does not exist: <child id>`. Children are written
  first, then the page, then the tree.
- A page cannot hold a page: `400 Invalid config: Illegal child node type:
PageNode`.
- Both refusals carry the diagnostic in the body's top-level `message`, with
  `reason` set to `Bad Request` and no other diagnostic field (verified
  2026-11-28: `PUT` of a fresh page id naming an absent child, then naming a
  `PageNode` child; the page id read `404` afterwards). `aic`'s write classifier
  reads only `message` for these.
- Deleting a tree deletes the page **and its children** — all four answered
  `404` afterwards, so `journey delete` needs no node deletes. Deleting a page
  node likewise deleted the child it held.
- `aic journey pull` before this was handled returned `(1 nodes)`, the page
  alone; the children were in no export or snapshot, so a change to one was
  invisible to `status`/`diff`/the §5 drift check and was never pushed.

`aic journey` now treats a page's children as part of the journey: they are
pulled into the same flat `nodes` map as every other node (the export layout is
unchanged), pushed before the page that names them, compared by `status`/`diff`
and found by `using-script`. An export written before this lists a page without
its children; `status` notes that, and a `push` with anything to write refuses
it before any write, naming each child it has no config for and saying to pull
again (an export that otherwise matches the tenant writes nothing and records
the tenant's copy as its snapshot). Writing the
page anyway would either be the 400 above (child absent) or silently adopt
whatever child config the tenant holds — neither is the export pushed. A page
config read without its `nodes` key is an incomplete read and fails the pull,
as in [23-promotion](23-promotion.md); one id listed under two node types, and
a page inside a page, are refused by both pull and push. Before writing,
`push` reads each node the export references and carries a body for that the
tenant's journey does not reference at the same type and id, and refuses to
replace one that exists with different content unless given `--force=reuse`:
the drift check cannot vouch for such a node, and it may belong to another
journey. A failed write is reported as not applied only when the agent
refused it before dispatch (locked, or its production gate) or when AM gave a
page `PUT` one of the two refusals above, the only answers measured as "not
applied"; any other failure, on any node type, is reported as possibly
landed.

### Redirect validation

| Op                    | Method | Path                                                    | Notes                                                                                                                                                         |
| --------------------- | ------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read `goto` allowlist | `GET`  | `/am/json{realm-path}/realm-config/services/validation` | `validGotoDestinations`. Decides whether a `goto` becomes the `successUrl` — see [`goto` and the success URL](#goto-and-the-success-url-verified-2026-11-03). |
| Validate a `goto`     | `POST` | `/am/json{realm-path}/users?_action=validateGoto`       | Body `{"goto": "<url>"}`, `Accept-API-Version: protocol=2.1,resource=3.0`. Returns `{"successURL": …}`; called by the hosted `/login/` UI.                    |

### Custom (designed) nodes

| Op                | Method | Path                                                 |
| ----------------- | ------ | ---------------------------------------------------- |
| List custom nodes | `GET`  | `/am/json/node-designer/node-type?_queryFilter=true` |

## Node catalog discovery (verified 2026-06-14)

Journey editing does not require a hand-built node reference. An AI coding agent
can enumerate the tenant's available node types, fetch a type's JSON schema
(property types, enums, defaults, descriptions, and display order), fetch the
starter template, and then author a valid node config from live tenant data.

Always send:

```http
Accept-API-Version: protocol=2.0,resource=1.0
```

The sandbox returned **235** built-in node types from `getAllTypes`. `tags`
group the catalog into useful buckets such as `marketplace`, `mfa`, and
`basic authn`.

| Op                                    | Method | Full path                                                                                                               | Body |
| ------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------- | ---- |
| List all built-in node types          | `POST` | `/am/json/realms/root/realms/{realm}/realm-config/authentication/authenticationtrees/nodes?_action=getAllTypes`         | `{}` |
| Fetch config schema for one type      | `POST` | `/am/json/realms/root/realms/{realm}/realm-config/authentication/authenticationtrees/nodes/{nodeType}?_action=schema`   | `{}` |
| Fetch starter template for one type   | `POST` | `/am/json/realms/root/realms/{realm}/realm-config/authentication/authenticationtrees/nodes/{nodeType}?_action=template` | `{}` |
| List custom designer-built node types | `GET`  | `/am/json/node-designer/node-type?_queryFilter=true`                                                                    | none |

### List all built-in node types

```json
{
  "result": [
    {
      "_id": "ScriptedDecisionNode",
      "name": "Scripted Decision",
      "tags": ["basic authn"],
      "metadata": {
        "tags": ["basic authn"]
      },
      "help": "Runs a server-side script to determine the next outcome.",
      "collection": false
    }
  ]
}
```

`_id` is the `nodeType` string used in tree node metadata and node config paths.
The CLI exposes this as:

```bash
aic journey nodes --realm alpha
aic journey nodes --tag mfa --json
```

### Fetch config schema for one type

```json
{
  "type": "object",
  "properties": {
    "script": {
      "title": "Script",
      "description": "The script to execute.",
      "type": "string",
      "propertyOrder": 100,
      "enum": ["[Empty]", "8f3b2c1d-0000-0000-0000-000000000000"],
      "default": "[Empty]"
    }
  }
}
```

For `ScriptedDecisionNode`, the `script` property's `enum` lists available
script UUIDs. The CLI wrapper prints the raw schema:

```bash
aic journey node-schema ScriptedDecisionNode --realm alpha
```

### Fetch starter template for one type

`ScriptedDecisionNode` returned:

```json
{
  "script": "[Empty]",
  "outcomes": [],
  "outputs": ["*"],
  "inputs": ["*"]
}
```

The CLI wrapper prints the raw template:

```bash
aic journey node-template ScriptedDecisionNode --realm alpha
```

### List custom designer-built node types

This endpoint is realm-less: do not add `/realms/root/realms/{realm}`. The
sandbox returned one custom node type. Its object shape is not fully
characterised yet, so client code should keep entries opaque.

```json
{
  "result": [
    {
      "_id": "custom-node-type-id",
      "name": "Custom node type"
    }
  ]
}
```

### ESVs in node config: wrapped, or not, depending on the field (verified 2026-08-26)

A node field can hold an ESV placeholder — `&{esv.some.name}` — and **the wire
shape depends on the field, not on the value**. Established by decoding every
node in both realms (1,119 of them) and tallying every placeholder:

| Shape                         | Fields seen carrying it                                                                                                                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"$string": "&{esv.…}"}`     | `PersistentCookieDecisionNode.hmacSigningKey`, `SetPersistentCookieNode.hmacSigningKey`                                                                                                               |
| `{"$int": "&{esv.…}"}`        | `RetryLimitDecisionNode.retryLimit`                                                                                                                                                                   |
| bare `"&{esv.…}"`, no wrapper | `product-CaptchaNode.{siteKey,secretKey,scoreThreshold}`, `product-ReCaptchaNode.{siteKey,secretKey}`, `product-Saml2Node.idpEntityId`, `PushRegistrationNode.issuer`, `SetSuccessUrlNode.successUrl` |

Three consequences for a client:

- **`$int` exists.** A reader that only knows `$string` reports
  `expected number, got map` on a perfectly ordinary retry-limit node. There is
  no way to guess which integer fields accept one; find out by reading the
  realm.
- **A wrapped field is wrapped even when it holds a literal**, and a bare field
  stays bare even when it holds a placeholder. Do not decide by inspecting the
  value.
- **An integer field that accepts an ESV cannot be typed as an integer**
  anywhere downstream, because `4` and `&{esv.otp.retry.limit}` have to share
  one type. A string that is either digits or a placeholder is the shape that
  works.

### A node's `?_action=schema` is not the whole story (verified 2026-08-26)

`ConfigProviderNode` returns **`nodeVersion`** on every read, and it is absent
from that type's `?_action=schema` **and** from its `?_action=template`. A
client that treats the schema as the allowlist rejects the node.

So validate a client's field list against **live nodes**, not against the schema
endpoint. The schema is a good starting point and an incomplete one.

Related: several types have no `properties` at all — `RecoveryCodeDisplayNode`,
`OathDeviceStorageNode`, `product-WriteFederationInformationNode`,
`DataStoreDecisionNode`. That is a legitimate no-config node, not a failed read.

### Custom `designer-…` node types are tenant-scoped

`GET /am/json/node-designer/node-type?_queryFilter=true` lists node types built
in the console's node designer. Their `nodeType` on a tree is
`designer-<32 hex chars>` — **the id is part of the type name**, so the type
name itself is tenant-specific and cannot be written into shared tooling. The
sandbox has one, used by 16 nodes, whose `name` is `null` and whose entire
schema is a single `toggle` boolean.

Their per-type schema _is_ fetchable at
`…/authenticationtrees/nodes/designer-<id>?_action=schema`, so a client can
handle them — but only by discovering them at run time, never from a static
table.

### The device-profile node family (verified 2026-08-26)

Three types that work together — collect a profile, compare it to the saved
ones, save the new one — captured because a full-realm generate stopped on each
in turn. Field names and defaults are from each type's own `?_action=schema` and
`?_action=template`, cross-checked against the live nodes in `bravo`.

| Type                         | Fields (template default)                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `DeviceProfileCollectorNode` | `maximumSize` (`"3"`), `deviceMetadata` (`true`), `deviceLocation` (`false`), `message` (`{}`)                |
| `DeviceMatchNode`            | `script` (`01e1a3c0-…328cff`), `useScript` (`false`), `acceptableVariance` (`0`), `expiration` (`30`)         |
| `DeviceSaveNode`             | `maxSavedProfiles` (`5`), `saveDeviceMetadata` (`true`), `saveDeviceLocation` (`true`), `variableName` (`""`) |

Three things in there are easy to get wrong:

- **`maximumSize` is a string**, not a number. The template ships `"3"`.
- **`DeviceMatchNode.script` is always sent**, whether or not `useScript` is
  true, and its default is the Ping-shipped
  `Authentication Tree Decision Node Script`. That id is
  `01e1a3c0-038b-4c16-956a-6c9d89328cff` in **both** `alpha` and `bravo`, and
  the script is `default: true`, so it is a stock id rather than a per-tenant
  one — checked in both realms rather than assumed.
- **`variableName` is in the schema and the template but absent from every live
  node.** AM drops the key rather than storing an empty string, so a client that
  treats "absent" as "unmodelled" will reject a perfectly ordinary node.

### Social login nodes (verified 2027-01-01)

Measured in `alpha` with throwaway OAuth 2.0 and OpenID Connect providers whose
authorization server was a client in `bravo`. The two scripts' own bindings and
return rules are in `12-script-bindings-matrix.md` ("Social IdP profile
transformation …" and "Social provider handler node").

| Type                          | Fields (template default)                                                                                                                                                                                                                | Outcomes                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `SelectIdPNode`               | `includeLocalAuthentication` (`true`), `filteredProviders` (`[]`), `identityAttribute` (`"mail"`), `passwordAttribute` (`"password"`), `offerOnlyExisting` (`false`)                                                                     | `socialAuthentication`, `localAuthentication`             |
| `SocialProviderHandlerNodeV2` | `clientType` (`"BROWSER"`, or `NATIVE`), `usernameAttribute` (`"userName"`), `storeTokens` (`false`), `detectConnectionTimeOut` (`false`), `subjectAttribute` (`"iplanet-am-user-alias-list"`), `script` (required, no template default) | `ACCOUNT_EXISTS`, `NO_ACCOUNT`, `SOCIAL_AUTH_INTERRUPTED` |

The older `SocialProviderHandlerNode` has only the first two outcomes and no
`detectConnectionTimeOut`; it was not run. Providers are the documents under
`realm-config/services/SocialIdentityProviders/<type>/<name>`.

**Choosing a provider (`SelectIdPNode`).**

- With several choices it sends one `SelectIdPCallback`: output `providers`, a
  list of `{provider, uiConfig}` with `{provider: "localAuthentication"}` last
  when local is on, and `value` `""`; input `IDToken1` `""`. The order of the
  providers was not alphabetical and was not understood.
- A provider's name is the answer. It goes to shared `selectedIdp`. The answer
  `localAuthentication` takes that outcome and is not kept. A blank answer is
  asked again. An unknown name, or `localAuthentication` when it is off, is the 401.
- One choice is taken without asking: a single usable provider with local off,
  or local with no usable provider (`selectedIdp` is then
  `"localAuthentication"`). No choice at all is the 401. A disabled or unknown
  name in `filteredProviders` is no choice.
- As a page's child its callback moves to the front of the page's. A page whose
  only provider needs no asking is not shown.

**Sending the user (`SocialProviderHandlerNodeV2`).** It needs only shared
`selectedIdp`, which a script may set. An unknown or disabled provider is the 401. Otherwise it sends one `RedirectCallback` with no `_id` and no inputs:
`redirectMethod` `GET`, `trackingCookie` `true`, and `redirectUrl`

```text
<authorizationEndpoint>?response_type=code&client_id=…&redirect_uri=<as configured, not encoded>&scope=openid%20profile&code_challenge=…&code_challenge_method=S256&state=…
```

An OpenID Connect provider's has `nonce=…&` first. `pkceMethod: NONE` leaves out
both challenge parameters, and `code_verifier` is still put in state.

**The return.** The previous response is posted back with the provider's `code`
and `state` in the **query string**; its `authId` alone is enough. An `authId`
alone without a code sends the user again with a new `state`. A code with a wrong
or missing `state`, or one the provider refuses, is the 401.

An answer with `error`, or with no `code`, takes `SOCIAL_AUTH_INTERRUPTED` and
runs neither script. Shared state then has `provider`, `selectedIdp`, `state`,
`code_verifier`, null `data` and `landingPage`, and for OpenID Connect `nonce`.
A journey that loops back to the node sends the user again and can finish. Going
back to it in the request that took `NO_ACCOUNT` takes `SOCIAL_AUTH_INTERRUPTED`
at once, and only `expectProfileInformation` is dropped.

**A completed login** runs the provider's `transform`, then the node's `script`.
Either one throwing or returning something that is not a map is the 401, as is a
profile without the provider's `authenticationIdKey`. Afterwards:

- **Alias.** `<provider>-<subject>`, where the subject is the raw profile's
  `authenticationIdKey`, whatever the transform returned. A numeric subject is
  written as a double (`<provider>-7.0`).
- **Outcome.** `ACCOUNT_EXISTS` when a user's `aliasList` holds the alias, and
  that user's `userName` becomes shared `username`. Otherwise `NO_ACCOUNT`, even
  when the script named an existing user.
- **`username`.** The script's `userName` for a new user; `null` or none leaves
  an earlier username alone.
- **Transient `objectAttributes`** is the script's map without `userName`, with
  the alias added to `aliasList`. **Shared `objectAttributes`** is what was there
  with `userName` added.
- **Shared** also has `access_token`, `id_token`, `scope`, `token_type`,
  `expires_in` (3599), `expireTime`, `expectProfileInformation` (`true`) and, for
  OpenID Connect, `claims_set`, a Java map of the ID token's claims.
- **Transient `socialOAuthData`** is `{<provider>: {…}}` with the shared keys
  above and the earlier ones. `storeTokens: true` adds transient `access_token`.
- What either script puts in state reaches the nodes after it, and not the other
  script.

## Editing journeys — pull / edit / push workflow (verified 2026-06-14)

Audience: AI coding agents editing tenant journeys from the workspace. Use this
loop:

```bash
aic journey pull <name>
# edit workspace/<tenant>/journeys/<realm>/<name>.json
aic journey push <name>
```

The workspace file is a JSON object with `{ "tree": object, "nodes": object }`.
`tree` is the authentication tree document. `nodes` is a map keyed by node UUID,
where each value is that node's separately fetched configuration. A page's
children are in `nodes` too, though the tree does not list them (see
[Page nodes and their children](#page-nodes-and-their-children-verified-2026-11-25)).

To author a new node:

1. Run `aic journey nodes --realm alpha` to find the `nodeType`.
2. Run `aic journey node-template <nodeType> --realm alpha` for a starter
   config.
3. Run `aic journey node-schema <nodeType> --realm alpha` to see valid fields,
   enum values, defaults, and property types.
4. Add the node config under `nodes` keyed by a fresh UUID.
5. Wire the same UUID into `tree.nodes` with `nodeType`, `connections`, `x`/`y`,
   and any other metadata the tree uses.
6. Update the relevant `connections` from existing nodes so the graph can reach
   the new node.

Write semantics verified live on 2026-06-14:

- Tree and node create/update both accept a plain `PUT`; no `If-Match` or
  `If-None-Match` header is required. Create returned 201, update returned 200.
- Tree and node `PUT` reject `_id`, `_rev`, and any non-whitelisted attribute
  with `400 "Invalid attribute specified"`. For trees, the response
  `detail.validAttributes` listed: `description`, `enabled`, `entryNodeId`,
  `identityResource`, `innerTreeOnly`, `maximumIdleTime`, `maximumSessionTime`,
  `mustRun`, `noSession`, `nodes`, `staticNodes`, `transactionalOnly`,
  `treeTimeout`, `uiConfig`. The client strips top-level `_id`/`_rev` before
  writing and leaves nested node metadata, connections, and config untouched.
- `DELETE .../trees/{name}` returned 200, and a follow-up `GET` returned 404.
- Trees and nodes have `_rev`, but it is content-derived: re-PUTting
  byte-identical content returned the same `_rev`. Treat `_rev` equality as
  content equality, not a monotonic revision counter.

Conflict detection is therefore content-snapshot based. `aic journey pull`
writes the export to:

```text
workspace/<tenant>/journeys/<realm>/<name>.json
```

and writes the same pulled bytes to:

```text
workspace/<tenant>/journeys/<realm>/.snapshots/<name>.json
```

On `aic journey push <name>`, the CLI re-pulls the remote tree and nodes, loads
the snapshot baseline, strips every `_rev` key before comparison, and pushes
only if the remote still matches the snapshot. If the remote drifted, push
aborts with a message naming whether the tree and/or node configs changed. Use
`--force` only when intentionally overwriting remote drift or creating from a
local export with no snapshot baseline.

`aic journey delete <name>` requires `--force`; without it the CLI prints what
would be deleted and exits without changing AIC. Before deleting an AM script,
run:

```bash
aic journey using-script <script-uuid> --realm alpha
```

It lists journeys with a node whose config holds the script UUID in a top-level
`script` or `scriptId` field, deciding on the config alone, not the type name.
Each journey is searched on its own: its tree, every `PageNode` it reaches
(the only way to find the children the tree does not list), and the config of
every node, in the tree or a page, of a type that can hold a script —
`ScriptedDecisionNode`, `DeviceMatchNode` (counted by its `script` field
whether or not `useScript` is set), `ConfigProviderNode`, and any other type
whose name contains `Script`. The order of those reads is not fixed. A journey's
search stops at its first match, so some of its nodes may never be read, and
a node two journeys share may be read again for the second. When a journey's
answer is unknown — a read failed, or a reply (listing row, tree, page,
config) could not be used — and no match settled it, the command still prints
what it found but exits non-zero, and `--json` prints
`{"journeys": [...], "incomplete": true, "unread": [...]}` instead of the plain
array, because a missing journey is then not evidence the script is unused. A
realm listing that fails outright is an error with no output.

## Object shape (real example from sandbox)

```json
{
  "_id": "_VerifyEmail",
  "_rev": "1872923965",
  "identityResource": "managed/alpha_user",
  "entryNodeId": "a0000005-…",
  "innerTreeOnly": false,
  "description": "Verify a user's email address",
  "noSession": false,
  "mustRun": false,
  "enabled": true,
  "transactionalOnly": false,
  "uiConfig": {},
  "staticNodes": {
    "e301438c-0bd0-429c-ab0c-66126501069a": {
      "x": 700,
      "y": 300
    }
  },
  "nodes": {
    "a0000005-…": {
      "connections": {
        "disallowed": "e301438c-…",
        "ok": "a0000006-…"
      },
      "displayName": "Called As Inner Journey?",
      "nodeType": "ScriptedDecisionNode",
      "version": "1.0",
      "x": 60,
      "y": 427.75
    },
    "a0000006-…": {/* HOTP Generator … */}
  }
}
```

- **Has `_rev`**, but verified 2026-06-14 as content-derived. We use
  content-snapshot conflict detection and do not send `If-Match`.
- `nodes` is a map keyed by UUID. Each node's connections reference other node
  UUIDs (or built-in outcomes like `true`/`false`).
- `entryNodeId` points to the entry node UUID. Built-in sentinel
  `"e301438c-0bd0-429c-ab0c-66126501069a"` = failure node.
- `staticNodes` holds positions for built-in Success/Failure nodes. These do not
  have separately fetchable node configuration. **It is optional** — see the
  survey below.

## Realm-wide survey of tree bodies (verified 2026-08-14)

Every tree in `alpha` was fetched **individually** (`GET …/trees/{name}`, not
just the `_queryFilter=true` list form) and the key sets tallied: **36 trees,
178 tree nodes**. Counts below are over that population; they say what does
occur, not what the API forbids.

### Observed `uiConfig` keys; `annotations` is a JSON-encoded string

| Key           | Trees    | Value                                                                     |
| ------------- | -------- | ------------------------------------------------------------------------- |
| `categories`  | 19 of 36 | value shape not characterised in this survey                              |
| `annotations` | 6 of 36  | a **string** containing JSON — `{"forNodes":{},"structural":[]}` on all 6 |

No other `uiConfig` key occurred on any of the 36 trees. The survey establishes
the wire type, not the field's semantics: `annotations` is a JSON-encoded
string, not a nested object. Preserve it unchanged; a typed decoder must not
model it as an object.

**This bites fail-closed consumers.** The sibling
`terraform-provider-pingone-aic` allowlisted `categories` as the only permitted
`uiConfig` key and treats an unknown key as an error by design; all 6 annotated
trees were therefore rejected outright — a sixth of the realm unreadable —
because this file had never recorded that `annotations` occurs. Anything that
validates the tree body must allow it. See `99-quirks-and-open-questions.md`
(2026-08-14).

### `staticNodes` is optional

**3 of 36 trees have no `staticNodes` key at all.** Treat it as absent, not as
an empty object. Where present, the 96 entries observed carry only `x` and `y` —
no other key appeared.

### Tree node metadata key set observed in this survey

Across all 178 nodes in `tree.nodes`, the key set is exactly:

```text
connections  displayName  nodeType  version  x  y
```

All six were present on all 178 — none was ever absent — and `version` was the
string `"1.0"` on every one. This is an observed census, not an API allowlist:
clients must tolerate and preserve unknown keys.

### Session-timeout fields are real, writable, and omitted when unset

`maximumIdleTime`, `maximumSessionTime` and `treeTimeout` are in the tree's
`validAttributes` list (see the write-semantics note above) but appear on
**none** of the 36 trees. They are not vestigial: a `PUT` creating a tree with
`maximumIdleTime: 7`, `maximumSessionTime: 11`, `treeTimeout: 13` returned
**201** with all three echoed in the response body, and a subsequent `GET`
returned them too. (The probe tree was deleted afterwards and its removal
confirmed by a `GET` returning 404.)

So they are genuine optional tree attributes that AM simply omits from the
response when unset. Two consequences for clients: model them as optional rather
than required, and do not infer from a response that a field you did not set is
unsupported.

## Script references

A `ScriptedDecisionNode` (or any `*ScriptedNode`) holds the script's UUID in its
config. To find which journeys reference a given script, walk every tree's
`nodes` and inspect node configs — and read each `PageNode`, whose scripted
children the tree does not list. Useful for the "won't-break-anything" check
before deleting a script.

## Examples

```bash
# List the first journey in alpha
$SCRIPTS/verify-endpoint.sh \
  "/am/json/realms/root/realms/alpha/realm-config/authentication/authenticationtrees/trees?_queryFilter=true&_pageSize=1" \
  --header "Accept-API-Version: protocol=2.0,resource=1.0"
```

## Origin-based redirect (hosted UI → custom UI)

Verified 2026-08-13 on the sandbox: a journey **can** detect that it was started
from the hosted login UI and bounce the browser to a custom UI.

Hosted login on this tenant is the `@forgerock/platform-login` SPA. `/` 301s to
`/login/`; `/login/` and `/am/XUI/` serve the same HTML. The SPA POSTs
`/am/json/realms/root/realms/{realm}/authenticate`. That request carries the
browser `Origin` / `Referer`, which a next-gen scripted decision can read.

### What the script sees

`requestHeaders` is a case-insensitive multimap. `String(requestHeaders)` dumps
every key; `requestHeaders.get("origin")` / `.get("referer")` return a Java list
(use `.get(0)`). `keySet()` is blocked by the next-gen Java allow-list.

The list is not a formality: a client that sends the same header twice produces
a **2-element** list, in the order sent (verified 2026-09-08 —
`docs/api/12-script-bindings-matrix.md`). So `.get(0)` on an origin test means
"whichever `Origin` the caller listed first", and a caller can list two. For a
security decision, check `.size()` first and treat >1 as a request to refuse
rather than one to disambiguate.

When the client sends the headers, both arrive verbatim:

| Client `Origin`                 | `requestHeaders.get("origin").get(0)` |
| ------------------------------- | ------------------------------------- |
| _(omitted — curl / native SDK)_ | `null`                                |
| `https://tenant.example.com`    | same (hosted UI)                      |
| `https://journeys.example.com`  | same (custom UI; already in CORS)     |
| `https://evil.example.com`      | same (AM does **not** filter Origin)  |

`Host` is always the tenant hostname and cannot distinguish the two UIs. Hosted
pages send `referrer-policy: origin`, so do not rely on the Referer _path_
(`/login` vs `/am/XUI`).

### Emitting the bounce

`callbacksBuilder.redirectCallback(url, {}, "GET")` returns this callback on
`POST …/authenticate`:

```json
{
  "type": "RedirectCallback",
  "output": [
    { "name": "redirectUrl", "value": "https://custom.example/login" },
    { "name": "redirectMethod", "value": "GET" },
    { "name": "trackingCookie", "value": false },
    { "name": "redirectData", "value": {} }
  ]
}
```

The hosted login SPA handles that type: `handleRedirectCallback` reads
`redirectUrl` and calls `location.assign` (GET) or auto-submits a form (POST).
Verified by reading the live `/login/js/*.js` chunks. The wire details, and how
a client answers the callback, are in `25-journey-runtime.md`, "Redirect
callback".

An origin-gated first node, invoked three ways against `AIC-Rhino-Let-Probe`:

| `Origin`         | Result                                                         |
| ---------------- | -------------------------------------------------------------- |
| custom UI origin | `HiddenValueCallback` only — journey continues                 |
| tenant origin    | `RedirectCallback` + hidden — hosted UI would navigate away    |
| omitted          | `HiddenValueCallback` only — do **not** bounce API/SDK callers |

Sketch:

```javascript
var values = requestHeaders.get("origin");
var origin = values ? String(values.get(0)) : "";
var hosted = origin === "https://tenant.example.com";
if (hosted) {
  callbacksBuilder.redirectCallback(
    "https://journeys.example.com/login",
    {},
    "GET",
  );
}
outcome = hosted ? "redirect" : "continue";
```

After the bounce the custom UI starts a **new** authenticate. Its `Origin` is
the custom host, so the same node must not redirect again.

### Related, not substitutes

- **`RequestHeaderNode`** (`allowedHeaders`) can copy `origin` into shared state
  if you would rather keep the test out of the first script.
- **`SetSuccessUrlNode` / `SetFailureUrlNode`** only write shared state; the
  browser gets the URL with the journey's final response, not on first paint, and
  a journey that ends in a script's throw sends no failure URL (doc 25).
- **Theme `journeyFooterScriptTag`** (see `#user-theme-script-container` in
  `/login/` HTML) runs only inside hosted pages, so it can redirect without
  reading Origin — but it applies to every journey that uses that theme unless
  the script itself inspects the journey name in the URL.
- **`platformSettings.loginUrl`** in `/openidm/config/ui/configuration` is empty
  on this tenant and is the end-user-app login override, not a per-journey
  bounce.
- Custom UI origins still need a CORS configuration. The sandbox already has
  `web-portal`, `test-origin`, and `example-web-app` configs covering
  several of ours.

## Driving a journey from a server, and writing the node it runs

Verified 2026-08-25 building a one-node self-service registration tree
(`../../../aic-demos/capability-tokens/scripts/am/register.js`). Four things
that are not obvious and each cost a round trip:

**A node `PUT` accepts only its own config fields.** `ScriptedDecisionNode`
takes `script`, `outcomes`, `outputs`, `inputs` and nothing else — including no
`name`. Sending one is `400` with a `validAttributes` list in the body, which is
at least a helpful error. The human-readable label is `displayName` on the
**tree's** entry for that node, not on the node.

**Every tree connects to the same two built-in endpoints**, which are not nodes
you create:

```text
success  70e691a5-1e33-4ac3-a356-e7b6d60d92e0
failure  e301438c-0bd0-429c-ab0c-66126501069a
```

**Next-gen scripted decision has no `action.send`.** The `action` binding
exposes `goTo`, `withErrorMessage`, `withHeader`, `suspend` and friends — no
send. Callbacks are _accumulated_ on `callbacksBuilder`. If a pass queues any, AM
sends them and suspends the node even if `action.goTo()` also ran. The queued
callbacks win and the outcome is discarded (orchestrator AIC-lane probe,
2026-09-30; see `12-script-bindings-matrix.md`):

```javascript
if (callbacks.isEmpty()) {
  callbacksBuilder.nameCallback("Email address");
  callbacksBuilder.passwordCallback("Password", false);
  callbacksBuilder.stringAttributeInputCallback(
    "roles",
    "Roles",
    "orders.reader",
    true,
  );
} else {
  // …read them, do the work…
  nodeState.putShared("username", email); // or success has no subject
  action.goTo("created");
}
```

**`action.goTo()` records the outcome; it does not stop the script.** There is
no early return in it, so everything after the call still runs — including a
second `goTo`, which wins. Verified 2026-08-25 by a registration node whose
`catch` block did this:

```javascript
try {
  openidm.create("managed/bravo_user", null, { … });
} catch (e) {
  action.withErrorMessage("Could not register " + email).goTo("error");
  // execution continues from here
}
nodeState.putShared("username", email);
action.goTo("created");        // …and this is the outcome AM acts on
```

The create failed, the node reported `created`, **AM issued a session, and the
`/authenticate` response carried a `tokenId` for a user that does not exist.**
The failure then surfaced one step later, as
`invalid_grant: Resource owner authentication failed` from the token endpoint —
pointing squarely at the wrong component. `return` after the `goTo`.

That combination is worth naming because it defeats the obvious check: a caller
that treats `tokenId` as proof the journey did its work will believe a node that
did nothing.

**The `callbacks.getXCallbacks()` getters return the submitted value itself**,
not a callback object:

```javascript
var email = String(callbacks.getNameCallbacks().get(0)); // works
var email = callbacks.getNameCallbacks().get(0).getName(); // TypeError
```

The error is explicit about it —
`Cannot find function getName in object carol@captoken.demo` — but only if you
are reading the tree's logs, which lag several minutes. Faster to build a
`textOutputCallback` with the diagnostics in it and read them straight out of
the `/authenticate` response.

**Driving it** is two posts: one with no body to collect the callbacks, then the
same document back with `callbacks[n].input[0].value` filled in.

```sh
URL="$TENANT_BASE_URL/am/json/realms/root/realms/bravo/authenticate?authIndexType=service&authIndexValue=CapTokenDemoRegister"
STEP=$(curl -sS -X POST -H 'Accept-API-Version: resource=2.0, protocol=1.0' \
  -H 'Content-Type: application/json' "$URL")
echo "$STEP" | jq '.callbacks[0].input[0].value="carol@example.com"' |
  curl -sS -X POST -H 'Accept-API-Version: resource=2.0, protocol=1.0' \
    -H 'Content-Type: application/json' -d @- "$URL"
# → {"tokenId":"…","successUrl":"/enduser/?realm=/bravo","realm":"/bravo"}
```

No `authId` juggling is needed — post the whole document back as it came.

A username+password PageNode (`UsernameCollector` + `PasswordCollector`) returns
both callbacks in that first response:

```json
{
  "authId": "…",
  "callbacks": [
    {
      "type": "NameCallback",
      "output": [{ "name": "prompt", "value": "User Name" }],
      "input": [{ "name": "IDToken1", "value": "" }]
    },
    {
      "type": "PasswordCallback",
      "output": [{ "name": "prompt", "value": "Password" }],
      "input": [{ "name": "IDToken2", "value": "" }]
    }
  ]
}
```

Fill `input[0].value` on each, POST the whole body back, get `tokenId`.
`Accept-API-Version: protocol=1.0,resource=2.1` is what we send; `resource=2.0`
returns the same shape.

### Session cookie name

`tokenId` is the session cookie **value**. The **name** is tenant-specific and
must be discovered, not hardcoded:

```http
GET /am/json/serverinfo/*
```

`cookieName` is a hex string (15 chars on this tenant). A 200 is returned with
or without `Accept-API-Version`; we send `protocol=1.0,resource=1.1`. Putting
the name in source is one more thing that breaks on another tenancy.

### Minting a session for a test

To give a journey a populated `existingSession`, run a **different** journey to
completion first and send its cookie on the second call. There is no way to
seed the binding directly: it is whatever session the request already carries.

Verified 2026-09-14 on the sandbox, with a negative control.

**The mini journey is one scripted decision node.** No Identify Existing User
node, no callbacks, no real user:

```javascript
nodeState.putShared("username", "alice");
action.goTo("true").putSessionProperty("rlProbe", "hello");
```

Wire its single outcome straight to the success node and leave `noSession`
false. One round trip returns `{tokenId, successUrl, realm}`:

```text
POST /am/json/realms/root/realms/alpha/authenticate
  ?authIndexType=service&authIndexValue=<tree>
```

**Then send the cookie.** The cookie _name_ is tenant-specific — read
`cookieName` from `GET /am/json/serverinfo/*` — and the value is `tokenId`:

```text
Cookie: <cookieName>=<tokenId>
```

The second journey then sees `existingSession` populated. Two things worth
knowing before you build on it:

- **The principal need not exist.** `alice` above is not a managed user —
  `GET /openidm/managed/alpha_user/alice` is 404 — and the session still
  carries `UserId: "alice"`, `Principals: "alice"` and
  `sun.am.UniversalIdentifier` of
  `id=alice,ou=user,o=alpha,ou=services,ou=am-config`.
  `nodeState.putShared("username", …)` is the whole mechanism. This is the same
  hazard as "a `tokenId` for a user that does not exist" above, used
  deliberately: it makes session fixtures cheap, and it means a session is not
  evidence that anybody was authenticated.
- **The receiving tree needs no special configuration.** The probe tree in this
  measurement was an ordinary default tree; nothing had to be set to make it
  accept an existing session.

**Custom properties survive.** `action.putSessionProperty(k, v)` in the mini
journey appears verbatim on `existingSession` in the next one — that is the
supported way to stage session state a test needs. The calls chain
(`action.goTo("true").putSessionProperty("a", "1").putSessionProperty("b", "2")`
sets both), and holding the builder in a variable and calling it twice works
the same way — the builder mutates rather than returning a copy.

**You cannot set a property AM owns.** `putSessionProperty("UserId", …)` and
`putSessionProperty("AuthLevel", …)` each make the _whole mini journey_ fail:

```text
HTTP 401  {"code":401,"reason":"Unauthorized","message":"Login failure"}
```

No tokenId, no error naming the property, nothing in the response tying the
failure to the call — and the journey is otherwise identical to one that
returns 200. Anything that generates these calls should refuse the AM-owned
names up front rather than let this surface as an authentication failure. The
list is the key table in
[12-script-bindings-matrix.md](12-script-bindings-matrix.md).

**Five properties track the principal**, so `putShared("username", …)` is how
you set them: `UserId`, `Principals`, `UserToken` (the bare name), plus
`Principal` and `sun.am.UniversalIdentifier` (the DN
`id=<principal>,ou=user,o=<realm>,ou=services,ou=am-config`). Measured
2026-09-14 with two different principals — the remaining properties did not
track it. Of those, `AMCtxId`, `OidcSid` and `authInstant` are per-run,
`Service` and `FullLoginURL` name the minting tree, and `Host`/`HostName` are
the caller's own address; none of them can be predicted by a test.

**Read it as a flat string map**, `for…in` to enumerate. Full key list and the
type caveat are in
[12-script-bindings-matrix.md](12-script-bindings-matrix.md). There is no
`username` key; the principal is `UserId`.

A probe that ends by _completing_ cannot report anything, because the
`/authenticate` response for a finished journey carries only
`{tokenId, successUrl, realm}`. End the probe with
`callbacksBuilder.hiddenValueCallback(...)` instead, and read the value out of
the `callbacks` array.

### What survives a callback round trip (verified 2026-09-14)

When a scripted decision node sends callbacks, the whole node re-executes from
the top once the client submits them. What it can still see is not what you
would guess.

| Written on the first pass      | Visible on the resumed pass                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| `nodeState.putShared(k, v)`    | **yes** — and still in `nodeState.keys()`                               |
| `nodeState.putTransient(k, v)` | **no** — `nodeState.get(k)` is `null` and the key is gone from `keys()` |

Transient state is **dropped, not promoted to secure state**. `nodeState.get`
reads transient → secure → shared, so a promoted value would have come back;
it did not, and it was absent from `keys()` too. That is the trap: a harness
that carries transient across a suspend lets a script that stashes a secret
there pass locally and fail on a tenant.

`resumedFromSuspend` is **`false`** on a callback resume. It belongs to
`action.suspend()` — the suspended-tree/magic-link feature — not to an ordinary
callback round trip. Do not read it as "am I on the second pass"; use
`callbacks.isEmpty()`, which is how AM's own idioms do it.

The measurement, one node, outcomes `["true"]`, ending in a result node that
dumps a HiddenValueCallback:

```text
shared:    "s1"           putShared survived
transient: "<null>"       putTransient did not
neverSet:  "<null>"       control: a key nobody set reads the same
resumed:   "false"        resumedFromSuspend on a callback resume
submitted: "probe-reply"  control: this really is pass 2
keys:      [probeShared, realm, authLevel]
```

`neverSet` is the control that makes `transient: "<null>"` mean something — it
proves a miss and a drop are indistinguishable, so the transient read really is
a miss. `submitted` is the control that proves the second POST re-entered the
same node rather than starting a new journey.

Two smaller observations from the same run. An **unanswered**
`HiddenValueCallback` comes back with its own `id` as the submitted input
(`input: [{name: "IDToken1", value: "__probe"}]`), not the value the script
sent out — so a client that echoes the array back unchanged is not submitting
nothing. And the ambient state differs between passes: `keys()` listed `realm`
and `authLevel` on the resumed pass but not `maxAuthenticationSessionDuration`,
which is another reason to diff per channel rather than compare whole states.

### Turning `tokenId` into an authorization code

With a session in hand, the OAuth authorize endpoint can be driven without a
browser. Do **not** follow the redirect — the code is in `Location`.

```http
POST /am/oauth2/realms/root/realms/{realm}/authorize
Cookie: <cookieName>=<tokenId>
Content-Type: application/x-www-form-urlencoded

client_id=…
response_type=code
redirect_uri=…          # must match a registered URI exactly
scope=openid …
state=…
decision=allow
csrf=<tokenId>
```

A 302 `Location` to the `redirect_uri` with `?code=` is success. Then
`POST …/access_token` with `grant_type=authorization_code`. PKCE
(`code_challenge` / `code_verifier`) is optional for a confidential client; the
browser path should send it, a headless caller that never exposes the redirect
does not need it. What each step answers, the tokens' claims and every refusal
measured are in
[05-oauth2-oidc.md](05-oauth2-oidc.md#authorization-code-from-a-journey-session-verified-2026-12-27).

This recipe works **only while the client has no `treeName`**. Pinning the
journey on the client turns `/authorize` into a transactional-authorization
challenge, and a pre-authenticated session no longer satisfies it — the
three-step flow that does is in
[05-oauth2-oidc.md](05-oauth2-oidc.md#pinning-the-sign-in-journey-treename)
(verified 2026-09-03). `authIndexType`/`authIndexValue` on the authorize URL do
**not** select the tree for a browser; only `treeName` does.

## `goto` and the success URL (verified 2026-11-03)

A `goto` on `/authenticate` becomes the journey's `successUrl` **only if the
realm's Validation Service allows it**
(`GET /am/json/realms/root/realms/{realm}/realm-config/services/validation`,
`validGotoDestinations`). The sandbox's list is the tenant FQDN
(`&{am.server.protocol|https}://&{fqdn}/*?*`) plus one IG host. A `goto`
outside the list is dropped **silently** — no error, the realm default
(`/enduser/?realm=/alpha`) comes back instead. Relative paths are accepted.

What sets the success URL, measured on a throwaway tree in `alpha`:

| Case                                                                     | `successUrl` returned |
| ------------------------------------------------------------------------ | --------------------- |
| no `goto`                                                                | realm default         |
| `goto` on the tenant host, or on a listed host                           | the `goto`            |
| `goto` on an unlisted host                                               | realm default         |
| script `nodeState.putShared("successUrl", <unlisted URL>)`               | that URL              |
| same, with a valid `goto` also on the request                            | the script's URL      |
| `SetSuccessUrlNode` with an unlisted URL, with or without a valid `goto` | the node's URL        |

So **a success URL set inside the journey is not validated and beats `goto`.**
`successUrl` in shared state is the key `SetSuccessUrlNode` writes; the
next-gen `action` has no success-URL method. A script can therefore read
`requestParameters.get("goto")` and copy it into shared state to honour an
unlisted `goto`.

**The hosted login UI goes through a second check, and that check still
passes.** After the journey succeeds, `/login/` posts the URL's own `goto` to
`POST …/users?_action=validateGoto` (`protocol=2.1,resource=3.0`) with the new
session cookie and redirects to the `successURL` it returns. With an unlisted
`goto` that endpoint falls back to the **session's** `successURL` property —
the script-set URL — and only without one to the realm default:

| Session minted by                    | `validateGoto` of the unlisted `goto` |
| ------------------------------------ | ------------------------------------- |
| a journey that copied `goto` (above) | the copied URL                        |
| an ordinary journey (control)        | realm default                         |

The UI behaviour is read from the tenant's `/login/` bundle, not driven in a
browser.

**Copying `goto` unchecked turns the journey into an open redirect** — the
allowlist is the protection being bypassed. Prefer adding the host to
`validGotoDestinations`. If the script route is needed, check the host against
an allowlist of its own (an ESV) before copying. A `goto=javascript:…` was
refused `403` at the edge before reaching AM; do not rely on that.

## Quirks

- **Tree ID is the name**, not a UUID. Renaming = delete + create (no in-place
  rename).
- **Tree names may contain spaces.** Two of the 36 trees in `alpha` have a space
  in their `_id` (e.g. `OAuth2 Client Authorization Test`). Anything that builds
  a URL path or a filename from a tree name must encode or sanitise it.
- **Node positions (`x`, `y`)** are floats and carry visual state from the UI
  editor. Preserve them on round-trip to avoid graph jiggle.
- **`uiConfig`** held only `categories` and/or `annotations` across the 36
  `alpha` trees surveyed, and `annotations` was a JSON-encoded **string** — see
  the survey above. Preserve unknown keys and values unchanged. An earlier note
  here said it "holds palette/zoom state when set"; the survey did not establish
  that semantic claim, so it is withdrawn.
- **`staticNodes` may be absent entirely** (3 of 36 trees), so a decoder must
  treat it as optional rather than defaulting it to an empty map.
- **`transactionalOnly: true`** journeys can't issue an SSO session — used for
  step-up MFA inside another flow.

### Tree `description` round-trips exactly (verified 2026-09-14)

Same result as the script `description` (`04-scripts.md`): a tree's
`description` comes back from `GET` byte-identical to what was `PUT` — tested
at 202 and 1024 characters and with multibyte content. Whitespace is
preserved.

So a tree description is a usable ownership marker, and a comparator may keep
it in the confirming-read comparison rather than normalizing it away.

## Verified against

- Date: 2027-01-01 — social login nodes, realm `alpha`: throwaway journeys,
  scripts, OAuth 2.0 and OpenID Connect providers, and users, against a
  throwaway client in `bravo`, driven headlessly through the provider's own
  login. Covers the redirect, the return with right, wrong and missing
  parameters, both loops, script results and throws, account matching, and
  `SelectIdPNode` alone and in a page. Every object was deleted and read back as
  `404`. No reproduce script — scratch files only.
- Date: 2026-11-25 — page children, realm `alpha`: throwaway journey with a
  `PageNode` holding a username collector, a password collector and a scripted
  decision node. Page `PUT` before its children was a 400 naming the missing
  child; a page inside a page was a 400; deleting the tree answered `404` for
  the page and all three children; a pull with the fixed `aic` returned all
  four nodes, a delete-then-push from that export recreated the journey and a
  re-pull was identical modulo `_rev`, and a change to a child made on the
  tenant showed in `status`/`diff` and blocked an unforced push. Objects
  deleted afterwards. No reproduce script — scratch files only.
- Date: 2026-11-03 — `goto` / success URL, realm `alpha`: throwaway tree
  (scripted decision → success, and scripted decision → `SetSuccessUrlNode` →
  success) driven with eleven `goto`/script combinations, then
  `users?_action=validateGoto` with each minted session's cookie; trees and
  script deleted afterwards. Hosted-UI redirect logic read from the
  `/login/` JS bundle. No reproduce script — scratch files only.
- Date: 2026-10-31 — node reads, realms `alpha` and `bravo`: every node of
  every journey (960) read `200` through `aic journey status`; a `GET` of
  `…/authenticationtrees/nodes/PageNode/<an id that does not exist>` is
  `404 Not Found`. So `aic` treats a node 404 as a node deleted on the tenant
  and any other failure as an unread node, which fails the export rather than
  omitting the node.
- Date: 2026-09-14 — tree `description` round trip, realm `alpha`: throwaway
  trees created with 202- and 1024-character and multibyte descriptions, read
  back and compared byte-for-byte, then deleted. No reproduce script — the
  probes were scratch files, not committed.

### Node and tree write/read-back normalization — 2026-09-14

Measured to build a content comparator for a _reused_ wrapper journey: what the
tenant adds, owns, or rewrites between a `PUT` and the confirming `GET`.
Throwaway resources under deterministic UUIDv5 ids, all deleted afterwards.

- Tenant: `<your-tenant>.forgeblocks.com`
- **Deterministic UUIDv5 ids are accepted** for scripts and for
  `ScriptedDecisionNode`, and a tree referencing a UUIDv5 node id provisions and
  resolves (all three `PUT`s returned **201**). Ids need not be random v4.
- **A `ScriptedDecisionNode` `PUT` accepts more than the documented
  projection.** Both a minimal body (`script`, `outcomes`) and a richer one
  carrying `_id`, `_type` and `_outcomes` returned **201**. An earlier reading
  of this doc implied the richer body would be rejected; it is not. The control
  is that both bodies were sent in the same pass against the same tenant.
- **`_type` and `_outcomes` are server-owned.** Sent on the rich body, they came
  back **changed** — the tenant replaces them with its own canonical form. Send
  them and a naive comparator reports drift on every confirming read. Strip them
  from the request and treat them as server-added on the response.
- Node read-back adds `_id`, `_rev`, `outputs`, `inputs` (plus `_type` and
  `_outcomes` when they were not sent). Nothing sent was dropped.
- Tree read-back adds `_id`, `_rev`, `innerTreeOnly`, `noSession`, `mustRun`,
  `transactionalOnly`, and a `version` key **inside each `nodes` entry**. That
  `version` is the entire reason a whole-`nodes` comparison reports a change.
- **Connections survive exactly**, values and key order both
  (`true,false,done` sent, `true,false,done` returned). `displayName`,
  `nodeType` and the `x`/`y` coordinates were returned unchanged.
- No reproduce script — the probe was a scratch file, not committed.

- Tenant: `<your-tenant>.forgeblocks.com`
- Date: 2026-05-17
- Calls: `GET …/authenticationtrees/trees?_queryFilter=true&_pageSize=1` (200
  OK, full structure as shown).
- Date: 2026-06-13
- Calls: re-verified tree list, tree read, and node read
  (`nodes/ScriptedDecisionNode/{id}`) live. Scripted decision nodes carry a
  `script` UUID reference.
- Date: 2026-06-14
- Calls: `POST …/authenticationtrees/nodes?_action=getAllTypes` (200 OK, 235
  result entries); `POST …/nodes/ScriptedDecisionNode?_action=schema`;
  `POST …/nodes/ScriptedDecisionNode?_action=template`;
  `GET /am/json/node-designer/node-type?_queryFilter=true` (200 OK, 1 result
  entry).
- Date: 2026-06-14
- Calls: `PUT …/authenticationtrees/nodes/ScriptedDecisionNode/{uuid}` create
  (201) and update (200); `PUT …/authenticationtrees/trees/test_push_probe`
  create (201) and update (200); byte-identical re-PUT kept the same
  content-derived `_rev`; `DELETE …/trees/test_push_probe` returned 200 and
  follow-up `GET` returned 404. Throwaway `test_push_probe` tree and node were
  cleaned up.
- Date: 2026-09-08
- Calls: next-gen and legacy scripted decisions on `AIC-Rhino-Let-Probe` /
  `AIC-Rhino-Legacy-Probe`, invoked with one header and one query parameter each
  sent **twice** (`run-journey-multivalue.sh`). Both engines reported 2-element
  lists in send order; the single-valued and comma-joined controls on the same
  request reported 1 element each.
- Date: 2026-08-13
- Calls: next-gen scripted decision on `AIC-Rhino-Let-Probe` dumped
  `requestHeaders` / `requestParameters` (Origin and Referer arrive when the
  client sends them; `Host` is always the tenant).
  `callbacksBuilder.redirectCallback` returned a `RedirectCallback` on
  `POST …/authenticate`. An origin-gated script redirected only when `Origin`
  was the tenant. Hosted `/login/` JS chunks contain `handleRedirectCallback` →
  `location.assign`. Probe script restored afterwards.
- Date: 2026-08-26 (second pass) — realms `bravo` and `alpha`, read-only.
- Calls: `?_queryFilter=true` on the node collection of all 53 node types the
  sibling Terraform provider models, in both realms — **1,119 node instances** —
  each decoded against that provider's typed catalog. Two gaps found and named
  above: the `{"$int": …}` ESV wrapper on `RetryLimitDecisionNode` (4 nodes,
  previously unreadable) and `ConfigProviderNode.nodeVersion` (absent from
  schema and template, present on every read). Also `?_action=schema` and
  `?_action=template` on `AuthLevelDecisionNode`, `ConfigProviderNode`,
  `CookiePresenceDecisionNode`, `EmailTemplateNode`, `OathDeviceStorageNode`,
  `OathRegistrationNode`, `OathTokenVerifierNode`, `product-CaptchaNode`,
  `product-ReCaptchaNode`, `product-Saml2Node`,
  `product-WriteFederationInformationNode`, `RecoveryCodeCollectorDecisionNode`,
  `RecoveryCodeDisplayNode`, `SetCustomCookieNode`,
  `WebAuthnAuthenticationNode`, `WebAuthnRegistrationNode`, and `designer-<id>`.
- Date: 2026-08-26 — realms `bravo` and `alpha`, read-only.
- Calls: `?_action=schema` and `?_action=template` on `DeviceMatchNode`,
  `DeviceSaveNode` and `DeviceProfileCollectorNode`; `?_queryFilter=true` on
  each type's node collection in `bravo` (two instances each) to confirm the
  live wire shapes against the schemas; `GET …/scripts/01e1a3c0-…` in both
  realms to establish that `DeviceMatchNode`'s default script id is stock
  (`default: true`, same id, same name) rather than tenant-specific.
- Date: 2026-09-03 — realm `bravo`, `TxnDemoLogin`.
- Calls: `GET /am/json/serverinfo/*` (200, `cookieName` present).
  `POST …/authenticate?authIndexType=service&authIndexValue=TxnDemoLogin` with
  `protocol=1.0,resource=2.1` returned `NameCallback` + `PasswordCallback`;
  posting them back returned `tokenId` and `successUrl`.
  `POST …/oauth2/…/authorize` with `Cookie: <cookieName>=<tokenId>`,
  `decision=allow`, `csrf=<tokenId>` and no redirect following returned 302 with
  `code` in `Location`. Setting the client's `treeName` to the same tree made
  that authorize 302 to `/am/UI/Login?authIndexType=composite_advice` with
  `TransactionConditionAdvice` instead; clearing `treeName` restored the code.
  `GET …/trees/TxnDemoLogin` (200, PageNode + DataStoreDecisionNode,
  `identityResource=managed/bravo_user`).
- Date: 2026-08-25 — realm `bravo`, `CapTokenDemoRegister`.
- Calls: two-post `/authenticate` conversations against the tree, with and
  without values on the `NameCallback`. A submission with a blank name reached
  the `catch` branch's `action.withErrorMessage(...).goTo("error")` and
  **still** returned a `tokenId` with `successUrl`, because the script continued
  to a second `goTo("created")`; a `GET managed/bravo_user?_queryFilter=…`
  confirmed no record was created. With a `return` added after the first `goTo`,
  the same submission returns the error and a valid submission creates the user
  with the chosen role. Probe users were deleted afterwards.
- Date: 2026-08-14 — realm `alpha`, contributed by the sibling
  `terraform-provider-pingone-aic` project.
- Calls: `GET …/authenticationtrees/trees/{name}` for **every** tree in the
  realm (**36 trees, 178 tree nodes** in total — the individual reads, not just
  the `_queryFilter=true` list), key sets tallied per tree and per node:
  `uiConfig` keys `categories` (19) and `annotations` (6) and nothing else;
  `staticNodes` absent on 3 trees and holding only `x`/`y` in its 96 entries
  where present; the six-key node metadata set present on 178/178 with
  `version == "1.0"` on 178/178; `maximumIdleTime`, `maximumSessionTime` and
  `treeTimeout` on 0/36. Plus `PUT …/trees/{probe}` carrying
  `maximumIdleTime: 7`, `maximumSessionTime: 11`, `treeTimeout: 13` → **201**
  with all three echoed, follow-up `GET` echoing the same, and a `DELETE` whose
  follow-up `GET` returned **404**. Both probe objects (this tree and the script
  probe in `04-scripts.md`) were deleted and their removal confirmed, and the
  realm was re-listed afterwards.

- Date: 2026-09-14
- Calls: `PUT …/scripts/{uuid}` ×2, `PUT …/nodes/ScriptedDecisionNode/{uuid}`
  ×2, `PUT …/authenticationtrees/trees/rl-probe-…`,
  `POST …/authenticate?authIndexType=service&authIndexValue=rl-probe-…` (200,
  NameCallback), then the same POST with the callback filled (200,
  HiddenValueCallback carrying the report above). Every resource deleted
  afterwards. Establishes what survives a callback round trip and that
  `resumedFromSuspend` is false on one.

## Source citations

- frodo-lib: `src/api/TreeApi.ts`, `src/api/NodeApi.ts`.
- fr-config-manager: `packages/fr-config-pull/src/scripts/journeys.js`,
  `packages/fr-config-push/src/scripts/update-auth-trees.js`.

## Open questions

- Resolved 2026-06-14: full inventory of built-in `nodeType` strings is
  available from `POST …/authenticationtrees/nodes?_action=getAllTypes` (235
  entries on the sandbox).
