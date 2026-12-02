# 08 — Logs (`/monitoring/logs`)

Implemented in: `src/logs/`

Implemented in: `src/logs/`

## Purpose

Fetch tenant audit + debug logs from AM and IDM. Stretch goal of
pingone-aic-manager ("log sync with compression + search") is built on this.

## Authentication

**NOT a service-account bearer.** The log API uses a separate, console-issued
API key pair sent as headers:

```
x-api-key:    <api_key_id>
x-api-secret: <api_key_secret>
```

**A service-account bearer cannot read logs (verified 2026-06-24).**
`GET /monitoring/logs/sources` and `GET /monitoring/logs?…` both return **401**
for an SA bearer — even one carrying all 13 grantable `fr:idc:*` scopes plus
`fr:am:*`/`fr:idm:*`. 401 (not 403) means the `/monitoring/logs/*` family is a
**separate auth plane** that only accepts the api-key header pair; scope is
irrelevant. There is no bearer path to log search — the key pair is mandatory.

These are generated in the admin console: **Tenant Settings → Log API Keys**.
Save the secret immediately on creation — it cannot be retrieved later.

There is also a key-management API (`/keys`) that uses the service-account
bearer token to mint new log keys programmatically — see frodo-lib
`src/api/cloud/LogApi.ts`. Bearer-auth fails against `/monitoring/logs/*` itself
(verified live: 401).

**⚠ `/keys` is NOT service-account-accessible (verified 2026-06-24).** Both
`GET /keys` and `POST /keys?_action=create` return **403 "insufficient scope"**
for an SA bearer — and they _still_ 403 after granting the SA **all 13**
`fr:idc:*` scopes it can hold (`analytics`, `telemetry`, `dataset`,
`certificate`, `promotion`, `release`, … — see the test in
`99-quirks-and-open-questions.md`). The endpoint accepts the bearer (not 401)
but no service-account scope satisfies it. Conclusion: **log-key management
requires an admin-_user_ token** (the cookie / AppAuth session our
cookie/userpass onboarding already mints via `session_to_bearer()`), not a
service-account token. The frodo-lib "SA mints log keys" claim is stale.

Implications for pingone-aic-manager:

- **Mint-on-demand is only possible while we hold an admin session** — i.e. at
  cookie/userpass onboarding time, or by re-authing as admin. An existing tenant
  that only has an SA cannot mint keys.
- **Default path: paste console-created keys** (Tenant Settings → Log API Keys)
  and store them in the vault. Always works.

## Endpoints (tenant-global)

| Op             | Method   | Path                                                  | Notes                                                                                                                             |
| -------------- | -------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| List sources   | `GET`    | `/monitoring/logs/sources`                            | Returns array of available source IDs.                                                                                            |
| Fetch logs     | `GET`    | `/monitoring/logs?source={src}&beginTime=…&endTime=…` | Time-bounded query.                                                                                                               |
| Tail logs      | `GET`    | `/monitoring/logs/tail?source={src}`                  | Most-recent ~15s window; pageable.                                                                                                |
| List API keys  | `GET`    | `/keys`                                               | **Admin-user bearer** (see below). CREST paged envelope; elements `{api_key_id, created_at, name}` — no secret.                   |
| Get API key    | `GET`    | `/keys/{id}`                                          | Admin-user bearer.                                                                                                                |
| Create API key | `POST`   | `/keys?_action=create`                                | Admin-user bearer. Body: `{"name":"..."}`. Returns `{name, api_key_id, api_key_secret, created_at}` — **secret only here, once**. |
| Delete API key | `DELETE` | `/keys/{id}`                                          | Admin-user bearer. → **204 No Content**.                                                                                          |

**Auth for `/keys` (verified 2026-06-24):** these need an **admin-user bearer**,
NOT a service-account token. Mint one via the same `idmAdminClient` PKCE flow
onboarding already uses (`session_to_bearer`, scope `openid fr:idm:*` — no extra
scope needed). With that token, `GET`/`POST create`/`DELETE` all succeed
(200/200/204). An SA bearer 403s on `/keys` no matter the scope (see auth
section). So pingone-aic-manager can auto-mint keys only while it holds an admin
session (onboarding); otherwise paste console-created keys.

## Query params (`/monitoring/logs`)

| Param                 | Type                              | Notes                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`              | string (comma-separated)          | Required. e.g. `am-access`, `idm-everything`.                                                                                                                                                                                                                                                                                                 |
| `beginTime`           | ISO 8601 (`2026-05-17T10:00:00Z`) | ≤24h before `endTime`; exclusive at an exact event timestamp.                                                                                                                                                                                                                                                                                 |
| `endTime`             | ISO 8601                          | Required if `beginTime` set; inclusive at an exact event timestamp.                                                                                                                                                                                                                                                                           |
| `transactionId`       | string                            | **Direct top-level param** — `&transactionId=<id>` filters to one transaction. This is the working path (verified via the `gt`-style call), not `_queryFilter`. Matches on a **prefix**, not an exact id — see below. The caller may also choose the id: send `x-forgerock-transactionid` on the AM request (`02-headers-and-versioning.md`). |
| `_queryFilter`        | CREST filter                      | Works on payload fields **only with a leading slash**: `/payload/level eq "ERROR"` filters, `payload/level eq "ERROR"` returns **500**. Matching is case-insensitive. Top-level `/source`, `/type` and `/timestamp` cannot be filtered. See "Filtering logs on the server" below.                                                             |
| `_pageSize`           | int                               | Default 1000, max 1000.                                                                                                                                                                                                                                                                                                                       |
| `_pagedResultsCookie` | opaque                            | From previous page.                                                                                                                                                                                                                                                                                                                           |

## Object shapes

### Log event

```json
{
  "timestamp": "2026-05-17T10:23:45.123Z",
  "source": "am-access",
  "type": "application/json",
  "payload": {
    "timestamp": "2026-05-17T10:23:45.123Z",
    "thread": "http-nio-...",
    "level": "INFO",
    "logger": "am.access",
    "message": "…",
    "context": "default",
    "mdc": { "transactionId": "abc-…" },
    "transactionId": "abc-…"
  }
}
```

`payload` may also be a raw string for non-JSON sources.

### Who-did-it fields differ between AM and IDM (verified 2026-08-10)

Both `am-access` and `idm-access` answer "who changed this", but not with the
same shape — do not write one parser for both.

|                     | `am-access`                                    | `idm-access`                                     |
| ------------------- | ---------------------------------------------- | ------------------------------------------------ |
| `payload.eventName` | `AM-ACCESS-ATTEMPT` / `AM-ACCESS-OUTCOME`      | the literal `"access"`                           |
| `payload.component` | present (e.g. `"Script"`)                      | **absent**                                       |
| `payload.userId`    | **full DN** — `id=<uuid>,ou=user,ou=am-config` | **bare uuid**                                    |
| `payload.roles`     | absent                                         | present (`["internal/role/openidm-svcacct", …]`) |
| `payload.realm`     | present (`"/alpha"`)                           | absent                                           |

The AM `userId` is character-for-character the resource's own `lastModifiedBy`
(verified for AM scripts — see `04-scripts.md`), so one resolver serves the
audit log and the object metadata. Resolve either form via
`GET /am/json/realms/root/users/{id}`, extracting the `id=` RDN for AM and using
the uuid verbatim for IDM.

**Every audited write appears more than once. Two separate de-duplications are
needed:**

1. **Attempt + outcome.** AM emits `AM-ACCESS-ATTEMPT` (no `response.status`)
   then `AM-ACCESS-OUTCOME` (`SUCCESSFUL`/`FAILED`). Always filter
   `/payload/eventName eq "AM-ACCESS-OUTCOME"`.
2. **A phantom failed `CREATE` in front of every `UPDATE`.** A `PUT` to an
   existing resource is logged as `CREATE`/`FAILED`/`statusCode 412` **and**
   `UPDATE`/`SUCCESSFUL`, in the same millisecond, under **one `transactionId`**
   — the server tries create, gets "already exist", then updates. Observed on
   both `am-access` (AM scripts) and `idm-access` (`/openidm/config/*`). Filter
   `/payload/response/status eq "SUCCESSFUL"` or a history view invents failures
   that never happened.

`/openidm/config/*` writes land in **`idm-access`**, not `idm-config`: a 24 h
`/payload/objectId sw "config"` query on `idm-config` returned zero events while
`/payload/http/request/path co "openidm/config"` on `idm-access` returned 66.

The `co` (contains) predicate works server-side on `/payload/http/request/path`,
so filtering to one resource needs no client-side pass. Match on the **resource
id**, not a path prefix: the record stores the absolute URL exactly as the
client sent it, and clients differ in which realm path form they use
(`docs/api/01-realms-and-paths.md`).

### API key (creation response)

```json
{
  "name": "pingone-aic-manager-dev",
  "api_key_id": "<uuid>",
  "api_key_secret": "<once-only secret — save immediately>",
  "created_at": "2026-05-17T..."
}
```

Subsequent GETs omit `api_key_secret`.

## Filtering logs on the server (verified 2026-12-02)

Measured on the sandbox with `aic logs range --source … --query …` against
fixed past windows, comparing each filtered count with the unfiltered count of
the same window (which was stable across repeated calls).

- **Several sources in one request.** `source=am-access,am-core,idm-core`
  returns all three, with cookie paging across them. Records are sorted within
  each source but not across sources, as with `am-everything`. Counts match the
  single-source requests exactly.
- **`am-everything` and `idm-everything` are the union of their parts:**
  `am-access`, `am-activity`, `am-authentication`, `am-config` and `am-core`;
  `idm-access`, `idm-core` and the other `idm-*` sources. Pulling only the
  sources a tool reads costs no more requests than the `*-everything` source.
- **`_queryFilter` needs a leading slash on every path.** These filter on the
  server: `eq`, `sw`, `co`, `pr`, `and`, `or`, `!( … )`, `true` and `false`,
  on `/payload/level`, `/payload/logger`, `/payload/message`,
  `/payload/eventName`, `/payload/component`, `/payload/exception` and nested
  paths such as `/payload/http/request/method`. The same paths without the
  slash return 500.
- **Matching is case-insensitive:** `/payload/level eq "warn"` matches `WARN`.
  The level strings are `DEBUG`, `INFO`, `WARN` and `ERROR`, not `WARNING`.
- **`/source`, `/type` and `/timestamp` return 500.** Time stays in
  `beginTime`/`endTime`, and a filter applies to every source in its request;
  it cannot be limited to one source.
- **Plain-text payloads** (`idm-core` lines are strings, not objects) match no
  payload-field filter, and `!( … )` keeps them: `!(/payload/level eq "DEBUG")`
  over plain-text records returns every record (measured on a sandbox tenant,
  2026-12-02).
- **A missing field** is false, so `!( … )` keeps the record:
  `!(/payload/http/request/method eq "GET")` over records without that field
  returns all of them, while `!(… eq "POST")` over records whose method is
  `POST` returns none (measured on a sandbox tenant, 2026-12-02).
- **A JSON `null` field** answers three ways (measured on a sandbox tenant,
  2026-12-02):
  - `pr` is true: null counts as present.
  - `eq` and `co` are an SQL-style unknown. The leaf drops the record, so does
    `!(leaf)`, and `leaf or true` keeps it.
  - `sw` is plain false, so `!(… sw …)` keeps the record.
- **Comparing with an empty string** (`eq ""`, `sw ""`, `co ""`) was not
  measured.
- **A filter is applied before paging.** Counted on a production tenant: a
  five-minute `am-core` window took five requests unfiltered and one request
  filtered to its `ERROR` lines, so a filter saves requests, not just bytes.
- **`/monitoring/logs/tail`** accepts several sources too. A `_queryFilter` on
  tail was not tested.

On the sandbox most `am-core` lines are `DEBUG`, so a pull that only needs
`INFO` and above can drop most of that source on the server with
`!(/payload/level eq "DEBUG")`.

## Rate limits

- **60 requests/min per environment.**
- **1000 log entries per response.**
- Exceeding → HTTP 429 with `Retry-After` header (seconds).
- Theoretical ceiling: 60 000 entries/min.

Built-in retry: see frodo-lib `LogApi.ts` for the exponential-backoff pattern
that honors `Retry-After`.

## Retention

- AIC retains logs for **30 days** server-side. For longer history, sync locally
  — which is exactly the stretch goal.

## Examples

```bash
# Bearer auth fails:
$SCRIPTS/verify-endpoint.sh "/monitoring/logs/sources"
# → HTTP 401

# Correct call (api key pair) — once we have a key:
curl -sS "$TENANT_BASE_URL/monitoring/logs/sources" \
  -H "x-api-key: $LOG_KEY_ID" \
  -H "x-api-secret: $LOG_KEY_SECRET"
```

## Quirks

- **Headers are lowercase** in the docs (`x-api-key`, not `X-API-Key`). HTTP is
  case-insensitive but be consistent for grep-ability.
- **`beginTime`/`endTime` window ≤ 24h.** Bigger windows return 400, naming the
  span you asked for:
  `13.89 days worth of data requested (…) Please limit the scope of your query to within a day: Cannot request more than one days worth of logs`
  (verified 2026-08-10). **The 24h cap is per query, not the retention limit** —
  events stay queryable for roughly 30 days, so reaching an older one means
  _moving_ a ≤24h window back, never widening it. Anything offering a "history"
  over these logs has to paginate in day-sized steps.
- **Time ranges are `(beginTime, endTime]`.** An event whose timestamp exactly
  matched the shared boundary of two adjacent live queries appeared in the
  first query (where it was `endTime`) and not the second (where it was
  `beginTime`). Contiguous pollers can therefore carry the prior end forward as
  the next begin without dropping or duplicating the boundary event (verified
  2026-09-10).
- **`/tail` first call** returns the last ~15s; subsequent calls with the
  returned `pagedResultsCookie` continue from where the last call left off. This
  is the streaming pattern.
- **Don't filter by array index** (`payload/things[0]/foo`) — server rejects.
  Filter by field equality only.
- **`_queryFilter` paths need a leading slash** (corrected 2026-12-02; this
  entry previously said most `payload/*` filters return 500 and that logs must
  be filtered client-side). `payload/logger eq "…"` returns **500 Internal
  server error**; `/payload/logger eq "…"` is applied on the server. The 500
  was the missing slash all along, not the field: without the slash even
  `payload/transactionId` returns 500 today. See "Filtering logs on the
  server" below.
- **`aic logs tx` matches on a PREFIX of the transaction id** — corrected
  2026-09-14; this entry previously claimed an exact match on the full id
  including the `-request-N/M` suffix, and that is wrong. AM stores the id
  decorated (`<root>/0/0`, `<root>/0/1`) and querying the bare undecorated
  root returns those children. See "Transaction id matching is a prefix match"
  below for the measurement and the collision it creates.
  Sub-requests AM makes while serving a request (notably the SAML
  `/am/AuthConsumer` POST) carry a _different_ root id and are still not
  returned — that half of the old entry stands. To follow one user action
  across genuinely different roots, `aic logs range` a few seconds either side
  and group by `payload.transactionId`. See `06-saml.md` → "Diagnosing a
  rejected assertion" for a worked example.
- **`transactionId` appears twice** in payload (top-level and inside `mdc`).
  They should match; use the top-level one.

## IDM transactions (verified 2026-10-31)

Measured on the sandbox with one IDM read,
`GET /openidm/managed/alpha_role?_queryFilter=true` sent with a caller-chosen
`X-ForgeRock-TransactionId: <root>`, then `aic logs tx <root>` per source:

| Source       | Events for `<root>`                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `idm-access` | **one** `access` event, stored as `<root>/0`, carrying `response.status` and `response.statusCode` |
| `am-access`  | `AM-ACCESS-ATTEMPT` + `AM-ACCESS-OUTCOME` for `/am/oauth2/introspect`, stored as `<root>/0/0`      |
| `idm-core`   | none                                                                                               |

So IDM has no attempt/outcome pair: its one `access` event is written when
the request finishes and is the completion signal for an IDM-only lookup. The
`am-access` rows are AM introspecting the bearer IDM was called with — an IDM
request authenticated by an access token produces an AM outcome under the same
root, which is why `aic logs tx` prefers the AM marker when both are asked for.
`idm-core` logs nothing for a plain read, so an empty `idm-core` result is
expected, not lag; it only has lines when a script or sync logs something.

All three lookups returned in 4–13s. A reported 180s timeout from
`aic logs tx --source idm-core` on another tenant was **not reproduced** here;
`aic` sets no client timeout of its own, so a 180s cut-off is the far end's.
A wide `logs range` or `logs grep` is the expensive shape — see the throughput
note under `aic logs grep` in `docs/CLI.md`.

### Writes correlate the same way (verified 2026-11-01)

Measured on the sandbox with a relationship-restore write: `aic managed
relationship map` sent `PATCH /openidm/managed/<obj>/<id>` carrying its saved
`X-ForgeRock-TransactionId: aic-<uuid>` and was killed with `SIGKILL` after
dispatch, before it recorded the result. About 40s later
`aic logs tx aic-<uuid> --source idm-access --wait` returned **one** `access`
event stored as `aic-<uuid>/0`, with `http.request.method` `PATCH`, the record's
path, `response.status` `SUCCESSFUL` and `response.statusCode` `200`. So the
terminal `access` event is the completion evidence for an IDM write as well as
a read. Not measured: a write that failed, and how long the log lags under load.

### Hook writes share the caller's transaction id (verified 2026-11-05)

Measured on the sandbox with throwaway managed objects. One `PATCH` sent with
`X-ForgeRock-TransactionId: <root>`, whose `onUpdate` queried a relationship and
created a record and whose `postUpdate` created another. `aic logs tx <root>`
over `idm-access`, `idm-activity`, `idm-core`, `idm-sync`, `idm-config` and
`idm-authentication` returned four events, all stored under `<root>/0`:

| source         | event      | what                                            |
| -------------- | ---------- | ----------------------------------------------- |
| `idm-activity` | `activity` | `CREATE` of the `onUpdate` side-effect record   |
| `idm-activity` | `activity` | `PATCH` of the parent, the next revision        |
| `idm-activity` | `activity` | `CREATE` of the `postUpdate` side-effect record |
| `idm-access`   | `access`   | the outer `PATCH`, `SUCCESSFUL`, `200`          |

`idm-activity` has one event per write the change caused: the request's own, and
every `openidm.create` or `patch` a hook made. Each carries `operation`,
`objectId`, the new `revision`, `runAs`, `userId`, `status`, and the full
`before` and `after` documents. `changedFields` was `[]` on this run. The
revisions' order is the phase order.

Reads are not in any of those sources. The hook's relationship query left no
event, and neither did an endpoint's `openidm.read` plus `openidm.query`: that
transaction held only the outer `POST`'s `idm-access` event. A script
`openidm.patch` has no access event of its own either. The access event is the
outer call, with `response.status`, `response.statusCode` and
`response.elapsedTime`.

Script `logger` output is not keyed by transaction id. `logger.info` from the
hook does reach `idm-core`, as `text/plain`, with no transaction id, so
`aic logs tx` does not return it. An endpoint's `logger.debug`, `info`, `warn`
and `error` were not found by transaction id either.

A script can read its own id. `context.transactionId.transactionId.value` is
`<root>/0`. Only that field was read; `context` itself carries the caller's
bearer and must not be logged. The way to make a read countable is to put that
value in a message the hook writes down
(`logger.info("TX " + tx + " read " + path)`), or to persist a counter. Finding
the logger line is a time-window scan of `idm-core`, not `logs tx`. One such
scan on the sandbox read about 80,000 events in 171 s.

Under contention the same rule holds, and a lost compare-and-swap attempt adds
no parent write. Ten concurrent revision-less appends, each with its own id
`<stem>-00` … `<stem>-09` (zero-padded, because matching is a prefix match — see
below — and `<stem>-1` would also return `<stem>-10`), trace on so every
`onUpdate` run created a sink record:

- `aic logs tx <stem> --source idm-access,idm-activity --wait` returned all ten
  requests. `aic logs tx <stem>-03` returned only that one. Each stored id was
  `<root>/0`.
- Every request had exactly one `idm-activity` `PATCH` of the parent, status
  `SUCCESS`, however many times `onUpdate` ran (one to ten times).
- Sink `CREATE`s equalled the `onUpdate` runs plus one `postUpdate` create, on
  every request. The log's 65 creates matched a query of the sink records (55 +
  10). Retried attempts' side-effect writes are logged. The parent write that
  lost the swap is not.

`pocs/managed-aggregate-cas/trace.mjs` prints this summary for an id or a stem:
write count by operation and object type, the object ids, and the access event's
status and latency. It does not count reads. A failed request's transaction, and
a `412` from a stale `If-Match`, were not measured; every call in the contention
run was `200`.

## Transaction id matching is a prefix match

Verified 2026-09-14 on the sandbox, against `am-access`.

`&transactionId=<id>` (and therefore `aic logs tx <id>`) returns every event
whose stored `transactionId` **starts with** the value given. Two consequences,
one useful and one dangerous.

**Useful:** AM appends a sub-request suffix to whatever root it has, so one
request is stored as `<root>/0/0` and `<root>/0/1`. Querying the bare `<root>`
retrieves both. A caller that supplies its own root id (see
`02-headers-and-versioning.md`) can therefore query for it verbatim, and a
caller that uses one root _stem_ across several requests can fetch all of them
in a single call.

**Dangerous:** the prefix relation also holds between ids the caller thinks are
distinct. Two requests sent as `<stem>-1` and `<stem>-10`:

```text
query <stem>-1   ->  <stem>-1/0/0   <stem>-1/0/1   <stem>-10/0/0  <stem>-10/0/1
query <stem>-10  ->  <stem>-10/0/0  <stem>-10/0/1
```

Step 1's query silently absorbs step 10's events. Nothing errors; the answer is
simply wrong, and wrong in the direction of returning _more_ than asked for,
which reads as a fuller log rather than as a bug. **Any scheme that numbers
sub-requests must zero-pad** (`<stem>-01` … `<stem>-99`) so that no id is a
prefix of another.

**Availability:** the events were queryable on the first poll, 9 s after the
request, including the two fetches themselves. That is a ceiling rather than a
measurement of the lag, taken on one source and one request type — do not quote
it as "logs appear within 9 seconds".

## Script logger lines, and the node completion record (verified 2026-11-25)

Sandbox tenant, realm `alpha`, `aic logs tx <id> --source am-authentication,am-access,am-core`
for requests sent with `x-forgerock-transactionid: <id>`. Four sources came back
for one `authenticate` request: `am-access` (`AM-ACCESS-ATTEMPT`,
`AM-ACCESS-OUTCOME`), `am-authentication` (the node/tree records), and `am-core`
(about 30 to 60 lines, mostly framework `DEBUG`).

**A script's `logger` output is in `am-core`, and it is keyed by transaction id**
for a journey script — unlike the IDM hook case above. One next-gen decision
script called `trace`, `debug`, `info`, `warn`, `error` once each:

| Call           | In `am-core`? | `payload.level` |
| -------------- | ------------- | --------------- |
| `logger.trace` | no            | —               |
| `logger.debug` | yes           | `DEBUG`         |
| `logger.info`  | yes           | `INFO`          |
| `logger.warn`  | yes           | `WARN`          |
| `logger.error` | yes           | `ERROR`         |

So **this tenant emits script `info` (and `debug`)**; the sandbox's level is not
the production one, and nothing here says what a production tenant emits. The
same run's framework lines (`org.forgerock.openam.auth.trees.engine.AuthTreeExecutor`,
`…scripting.StandardScriptEvaluator`) were `DEBUG`. The legacy logger has
`warning`, `error`, `debug`, `message`, not `warn` (`logger.warn` throws
`TypeError: Cannot find function warn`, and the tree fails `401`).

An `am-core` script line (field order as returned; the envelope `source`,
`timestamp`, `type` are the log API's):

```json
{
  "payload": {
    "context": "default",
    "level": "INFO",
    "logger": "scripts.AUTHENTICATION_TREE_DECISION_NODE.<script-uuid>.(<script name>)",
    "mdc": { "transactionId": "<id>/0" },
    "message": "KDEMO-INFO",
    "thread": "ScriptEvaluator-26",
    "timestamp": "2026-11-24T14:19:10.303Z",
    "transactionId": "<id>/0"
  },
  "source": "am-core",
  "timestamp": "2026-11-24T14:19:10.30361749Z",
  "type": "application/json"
}
```

`logger` is `scripts.<context>.<script uuid>.(<script name>)`, with context
`AUTHENTICATION_TREE_DECISION_NODE` for **both** the legacy and the next-gen
decision script (this is not the `…_NEXT_GEN` name `12-script-bindings-matrix.md`
records for a config provider node). `message` is exactly the string passed.

**The node completion record** is `am-authentication`, `AM-NODE-LOGIN-COMPLETED`,
one per node that completed, written in the same millisecond as the node's last
`am-core` line. `entries[0].info` has exactly these keys for a scripted decision
node whose script did not assign `auditEntryDetail`; when it did, a
`nodeExtraLogging` key joins them (shown after the JSON blocks below):

```json
{
  "payload": {
    "_id": "<uuid>-1574317",
    "component": "Authentication",
    "entries": [
      {
        "info": {
          "authLevel": "0",
          "displayName": "<node display name>",
          "nodeId": "<node uuid>",
          "nodeOutcome": "true",
          "nodeType": "ScriptedDecisionNode",
          "treeName": "<journey name>"
        }
      }
    ],
    "eventName": "AM-NODE-LOGIN-COMPLETED",
    "level": "INFO",
    "realm": "/alpha",
    "source": "audit",
    "timestamp": "2026-11-24T14:19:10.304Z",
    "topic": "authentication",
    "trackingIds": ["<uuid>-1574312"],
    "transactionId": "<id>/0"
  },
  "source": "am-authentication",
  "timestamp": "2026-11-24T14:19:10.304795551Z",
  "type": "application/json"
}
```

There is no `result` on it. A tree that fails writes `AM-TREE-LOGIN-COMPLETED`
with `result: "FAILED"` and `entries[0].info = {authLevel, ipAddress,
nodeExtraLogging: {…}, treeName}`; `nodeExtraLogging` is `{failureReason:
"Login failure"}` when a node routed to the Failure node and `{exception,
failureReason}` when a script threw. **A script can add to the node record, not the tree record.** Assigning the
script variable `auditEntryDetail` (a string, or an object; never a top-level
array) makes the node's record carry `entries[0].info.nodeExtraLogging =
{"auditInfo": <the value>}`, with the info keys otherwise unchanged. For
example, after `auditEntryDetail = {"k": "v", "list": ["a", "b"]};`:

```json
"info": {
  "authLevel": "0",
  "displayName": "<node display name>",
  "nodeExtraLogging": { "auditInfo": { "k": "v", "list": ["a", "b"] } },
  "nodeId": "<node uuid>",
  "nodeOutcome": "true",
  "nodeType": "ScriptedDecisionNode",
  "treeName": "<journey name>"
}
```

It is emitted on both engines and for either outcome, and not at all when the
script throws. It is not pre-bound (`typeof` is `"undefined"` until assigned).
The probes, the rejected array and the other forms are in `25-journey-runtime.md`,
"What a script can put in the audit log".

## Config writes: scripts, nodes and trees (verified 2026-12-01)

Measured on the sandbox (`tenant.example.com`, realm `alpha`) with throwaway
objects named `kikori-probe-<date>-*`: a script, a `SetSuccessUrlNode` and a tree
using it, each created, updated and deleted by a plain REST `PUT`/`DELETE` with
the service-account bearer, one call every 8 s, then logs pulled with
`aic logs range` over `am-access`, `am-config`, `am-core`, `am-activity`,
`am-authentication` and `idm-everything` until the counts stopped growing. The
script update is the positive control: it came out exactly as
[04-scripts](04-scripts.md) documents. Everything below was deleted afterwards
and re-listed.

**`am-access`**, per write: an `AM-ACCESS-ATTEMPT` and an `AM-ACCESS-OUTCOME`,
one `transactionId` (`<uuid>/0/1`), `request: {operation, protocol: "CREST"}`,
`http.request.method` `PUT` (`DELETE` for a delete), `http.request.path` the
absolute URL as the client sent it, `userId` the principal's full DN
(`id=<uuid>,ou=user,ou=am-config`), and a successful write's
`response.statusCode` empty.

| Object | `component`  | Path (after `/am/json/realms/root/realms/<realm>`)                         |
| ------ | ------------ | -------------------------------------------------------------------------- |
| script | `Script`     | `/scripts/<uuid>`                                                          |
| node   | **`Config`** | `/realm-config/authentication/authenticationtrees/nodes/<NodeType>/<uuid>` |
| tree   | **`Config`** | `/realm-config/authentication/authenticationtrees/trees/<name>`            |

A node and a tree are both `Config`; `Authentication Tree` and `Authentication
Node` (guessed before this) do not occur. Select a journey deploy by path.

- **A `PUT` onto an existing object logs a phantom `CREATE`/`FAILED`/`412`
  before the `UPDATE`/`SUCCESSFUL`**, same `transactionId`, for nodes and trees
  as for scripts. `response.detail.reason` of the refusal differs: a script
  `Script with UUID <id> already exist in realm /alpha`; a node `Unable to save
config: Service already exists`; a tree `Precondition Failed`.
- A genuine create is `CREATE`/`SUCCESSFUL` with a non-null
  `response.detail.revision`. An update's revision is `null` for a script but
  **non-null for a node and a tree**.
- **Deleting a tree** writes two `DELETE` attempts (the second with `userId`
  `id=dsameuser,ou=user,ou=am-config`, AM acting for itself) and two
  `DELETE`/`SUCCESSFUL` outcomes, both `dsameuser`, both with the tree's path in
  one `transactionId`; the revisions differ (one is the cascaded node's). A later
  `DELETE` of the node is `DELETE`/`FAILED`/`404` (`Not Found`), as
  [09-journeys](09-journeys.md) says.

**`am-config` does get a record, contrary to what these docs said before.** Each
successful write produces one `AM-CONFIG-CHANGE`, with the same `transactionId`
as the `am-access` pair, landing a few ms before its OUTCOME: `topic: "config"`,
no `component`, `operation` `CREATE`/`UPDATE`/`DELETE`, `userId` the principal's
DN, `runAs` `id=dsameuser,ou=user,ou=am-config`, and `objectId` the object's
place in AM's config tree:

| Object | `objectId`                                                                                                                                     |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| script | `ou=<uuid>,ou=scriptConfigurations,ou=default,ou=OrganizationConfig,ou=1.0,ou=ScriptingService,ou=services,o=<realm>,ou=services,ou=am-config` |
| node   | `ou=<uuid>,ou=default,ou=OrganizationConfig,ou=1.0,ou=<NodeType>,ou=services,o=<realm>,ou=services,ou=am-config`                               |
| tree   | `ou=<name>,ou=default,ou=OrganizationConfig,ou=1.0,ou=authenticationTreesService,ou=services,o=<realm>,ou=services,ou=am-config`               |

An `UPDATE` adds `changedFields` (the attributes that changed, e.g.
`["description","uiConfig"]` for a tree, `["successUrl"]` for a node; an
unchanged node write gave `[]`). A tree delete gives a `DELETE` record for the
tree and another, `userId` `dsameuser`, for each node it removed. `am-activity`,
`am-authentication` and `idm-everything` held nothing for any of these writes;
`am-core` held only debug lines under the same transaction ids.

**An import** (`aic journey push` of a bundle of two nodes and a tree) is the
same writes, one per object, no bulk record: a `PUT` per node (each its own
`transactionId`), then the `PUT` of the tree last. Re-pushing an unchanged
export writes every object again (each as phantom `CREATE`/412 plus `UPDATE`,
`changedFields` possibly empty). The `GET`s `aic` makes around the writes
(`404`s before a create) are `am-access` reads with `operation: READ` and their
own transactions; filter them out by method.

**A promotion is not a REST write on the target.** See the next section.

## Promotions: what a deploy between environments logs (verified 2026-12-01)

Read-only sweeps of three upper tenants' last 30 days (a UAT, a staging and a
production tenant), daily windows, with `aic logs query|range`. Each held at
least one promotion made from the admin console, and UAT also held promotions
made with `aic promotion`. The promotion reports themselves were not readable
there (the tokens lacked `fr:idc:promotion:*`, see
[23-promotion](23-promotion.md)), so what each promotion carried is not known;
the production one was a real release of journeys.

**The deploy is on `environment-access`, and nowhere else.** That stream is not
in the sandbox's source list below, but answers queries by name on these
tenants. Each call to the promotion API (see "The write cycle" in
23-promotion) is one `PROMOTION-ACCESS-OUTCOME`; select with
`/payload/http/request/path co "promotion"`:

| Call                                                | Meaning                                           | `statusCode` / `response.status` |
| --------------------------------------------------- | ------------------------------------------------- | -------------------------------- |
| `POST /environment/promotion/lock`                  | lock                                              | `202` / `SUCCESS`                |
| `POST /environment/promotion/promote`               | promote (dry run or real; the body is not logged) | `202` / `SUCCESS`                |
| `DELETE /environment/promotion/lock/<promotionId>`  | unlock                                            | `202` / `SUCCESS`                |
| `GET /environment/promotion/promote`, `/lock/state` | status polling, many per run                      | reads                            |
| `GET /environment/promotion/report(s)`, `/info`     | reads                                             | reads                            |

`userId` is a bare uuid (not a DN), `transactionId` `<uuid>/0`,
`request.detail.auth_type` `bearer_token`, and the user agent is the caller's (a
browser for the console, `aic/<version>` for the CLI). Select a deploy on the
`POST …/promote`; ignore every `GET`. The console's usual run is lock, promote,
unlock, lock, promote (a dry run, then the real one), so a dry run and a real
promotion look alike here: tell them apart by what follows.

**What a real promotion leaves on the target** is the "Restart workloads" step:
rolling restarts, a few minutes apart, over about a quarter of an hour after the
`promote`:

- `am-core`: raw Tomcat startup banners
  (`org.apache.catalina.startup.VersionLoggerListener`), one burst per AM pod;
- `am-config`: `AM-BOOT-JSON-UPDATED` (`component: "Boot Json"`,
  `objectId: "boot.json"`, empty `runAs`, no `userId`), one group per AM
  restart;
- `idm-core`: raw `org.forgerock.openidm.config.installer.JSONConfigInstaller`
  `setConfig` bursts, one per IDM pod.

**There is no per-object record.** No `am-access` `PUT`/`DELETE` on a tree, node
or script, no `AM-CONFIG-CHANGE` for the promoted objects, nothing under
`/openidm/config` in `idm-access`, and `idm-config` empty. A promotion does not
say which journeys it changed; only its report does. This is unlike the REST
shape above, where every object gets its own records.

**`AM-BOOT-JSON-UPDATED` alone is not a deploy.** Staging and production both
show the same groups on days with no promotion call at all (platform rollouts,
by the look of them, on the same days on both tenants). Pair the restarts with
an `environment-access` promote, never the other way round.

Hand edits in the console are separate and look like REST writes: an OAuth2
client edited after the production promotion was an `am-access` `Config`
`UPDATE` `PUT` plus an `AM-CONFIG-CHANGE` with `changedFields`, by the human,
with a browser user agent. Console journey-designer browsing is `am-access`
`ACTION` `POST`s (schema, `getType`, template listings), not writes.

Not verified: what a promotion carried (reports unreadable); the closing unlock
of the production run (outside the window pulled); what caused the
`AM-BOOT-JSON-UPDATED` groups before the lock on the production day.

## Source IDs (verified)

Live `GET /monitoring/logs/sources` on the sandbox returned:

```
am-access  am-activity  am-authentication  am-config  am-core  am-everything
ctsstore  ctsstore-access  ctsstore-config-audit  ctsstore-upgrade
idm-access  idm-activity  idm-authentication  idm-config  idm-core
idm-everything  idm-sync
userstore  userstore-access  userstore-config-audit  userstore-ldif-importer
userstore-upgrade
```

Note: **`idm-recon` is NOT in the live set** (it was in an earlier guessed
list). `am-everything` and `idm-everything` are the catch-all roll-ups and the
right CLI defaults for explicit transaction/range/query lookups. Sync uses the
curated signal-first list below.

## Source taxonomy — signal vs noise (verified 2026-06-30)

Default local sync should keep the structured, low-to-moderate volume sources
that support audit search and journey analysis, and skip the high-volume core
debug streams unless the user explicitly asks for them.

| Source              | Sync default       | Signal                                                                                |
| ------------------- | ------------------ | ------------------------------------------------------------------------------------- |
| `am-authentication` | Keep               | Journey progress: node and tree login events.                                         |
| `am-access`         | Keep               | AM access/audit outcomes, including who-changed evidence.                             |
| `am-activity`       | Keep               | AM identity changes and session activity.                                             |
| `idm-activity`      | Keep               | Managed-object changes with before/after, `changedFields`, `userId`.                  |
| `idm-config`        | Keep               | IDM config changes.                                                                   |
| `idm-access`        | Keep               | IDM API access events.                                                                |
| `am-core`           | Discard by default | CTS reaper and internal debug/WARN stream; operational noise except WARN/ERROR lines. |
| `idm-core`          | Discard by default | Raw-string FINE debug stream; operational noise except WARN/ERROR lines.              |

`idm-core` is the dominant payload behind `idm-everything` in the sandbox sample
(about 99%). Its events are raw JSON strings rather than structured payload
objects, mostly FINE-level traces from Felix OSGi health checks
(`org.apache.felix.hc.*`), recon-queue polling
(`openidm.sync.impl.queue.QueueConsumerFactory`), ClusterManager, RepoJobStore,
and Quartz internals. These records have no payload `_id`, no `eventName`, and
no user identity, so they add storage volume without audit or product signal.

`am-authentication` carries the journey-progress signal needed by the future
journey-progress view:

| Event                     | Fields                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `AM-NODE-LOGIN-COMPLETED` | `payload.entries[].info.{treeName,nodeId,displayName,nodeType,nodeOutcome,authLevel}`; no principal                                  |
| `AM-TREE-LOGIN-COMPLETED` | `payload.entries[].info.treeName`, `payload.result` (`SUCCESSFUL`/`FAILED`), `payload.principal[]` (username), `payload.userId` (DN) |

**Join key (verified 2026-07-01, re-corrected).** Group on the **full
`payload.trackingIds[0]`** value — used verbatim, with **no transformation**.
Both the node events and the tree event of one execution carry the **same** full
`trackingIds[0]` (e.g. `a3c45e03-1244-4a1e-98c8-3cde967c4de1-19612069`). That
string is the per-execution key.

Two earlier claims here were WRONG — do not repeat them:

- Do **not** join on `transactionId`: it is a per-HTTP-request id (`Root=1-…/0`,
  `…-request-2/0`) that differs within one execution.
- Do **not** strip the trailing `-<digits>` suffix, and do **not** key the tree
  event off `payload._id`. The `<uuid>` prefix before the numeric suffix is an
  **AM server/cluster instance id**, not an execution id — verified against
  AIC's own `Journey-Node-History` export, where a single base `a3c45e03-…`
  spans **3,226 distinct executions across 2,502 users and multiple journeys**.
  Stripping it merges thousands of executions into one (a rolled-up "attempt"
  with 1,000+ nodes is the symptom). The tree event's `_id` has a _different_
  base (its own logging instance) and matches node `trackingIds[0]` only by
  coincidence of prefix — it is **not** the join.

Verified against the prod log corpus's `prod-logs.json` (4,152
am-authentication events; `.ai/local.md` names the checkout):
grouping on full `trackingIds[0]` yields **322 executions** (median 19 nodes
each, max 49), of which 138 have a matching tree event (tree `trackingIds[0]` ∈
node `trackingIds[0]`; tree `_id` matches → 0) and 184 are node-only. Distinct
users 114, journeys 8 (Login, PartnerLogin, ResetPassword, …), results
127 SUCCESSFUL / 11 FAILED.

Order node events by `payload.timestamp`; the last node's outcome is the
furthest point reached. Journey name = the tree event's `treeName`
(authoritative; inner `InnerTreeEvaluatorNode` steps report the sub-tree's name,
so ~16% of executions have mixed node `treeName`s — prefer the tree event's).
Attempt result: tree `result=SUCCESSFUL` → COMPLETED, any other tree `result` →
FAILED, no tree event for a node group → ABANDONED. Skip
`AM-LOGIN-MODULE-COMPLETED`/`AM-LOGIN-COMPLETED` with
`authIndex=module_instance` — those are OAuth2 client/service-account module
logins (no `treeName`/`nodeId`), not user journeys.

The curated `aic logs sync` default source list is:

```
am-authentication,am-access,am-activity,idm-activity,idm-config,idm-access
```

The explicit `tx`, `range`, and `query` commands still default to
`am-everything,idm-everything` because they are user-driven lookups. Sync does
not default to the `-everything` rollups because that would mostly persist
`idm-core` and `am-core` debug noise. The sync path also applies an
`is_core_noise` post-fetch filter to every fetched page: if top-level `source`
ends with `-core` and `payload` is a raw JSON string without `WARN` or `ERROR`,
the event is dropped before insertion. Structured core payloads and WARN/ERROR
raw strings are retained. This filter always runs during sync, including when a
user explicitly syncs `--source idm-core` or `--source am-core`.

## Verified against

- Date: 2026-11-05 — IDM hook writes under a caller-supplied transaction id,
  sandbox, throwaway managed objects. One `PATCH` with `onUpdate` and
  `postUpdate` side effects, then ten concurrent `PATCH`es with zero-padded
  ids. `aic logs tx` over `idm-access` and `idm-activity` (and, for the single
  call, `idm-core`, `idm-sync`, `idm-config`, `idm-authentication`). Activity
  shows the committed parent write once and every retried hook write; reads
  and script logger lines do not. See "Hook writes share the caller's
  transaction id".
- Tenant: `tenant.example.com` (the pingone-aic-manager
  sandbox)
- Date: 2026-09-14 — transaction-id matching and caller-supplied ids
- Calls: `GET /am/json/realms/root/realms/alpha/scripts?_queryFilter=true`
  with `x-forgerock-transactionid` supplied, plus a control with no header.
  `aic logs tx --source am-access` then fetched both. The control is what makes
  the result readable: an empty return for the supplied arm alone would have
  meant "AIC ignores supplied ids", and an empty return for both would have
  meant "the query or the lag is wrong" — both arms returning 4 events
  distinguishes them. A second pair sent as `<stem>-1` / `<stem>-10` established
  the prefix behaviour and the padding requirement.
- Date: 2026-06-30 (journey join key re-corrected 2026-07-01 — full
  `trackingIds[0]`, not the stripped base or tree `_id`)
- Calls:
  - `GET /keys` (Bearer, our SA scopes) → **403 insufficient scope** (endpoint
    exists, scope-gated — see scope-gap note above).
  - `GET /monitoring/logs/sources` (api-key pair) → **200**; source list above.
    A prior 2026-06-24 call with a rotated/revoked key returned **401**,
    confirming the api-key auth failure mode.
  - Source list above + `transactionId`/`beginTime`/`endTime`/
    `_pagedResultsCookie` query shapes confirmed against working reference
    scripts (the same prod log corpus; `.ai/local.md` names it).
  - `/keys` full lifecycle verified live via an **admin-user bearer**
    (`idmAdminClient` PKCE, scope `openid fr:idm:*`): `GET /keys` → 200 (CREST
    envelope, elements `{api_key_id, created_at, name}`);
    `POST /keys?_action=create {name}` → 200 returning
    `{name, api_key_id, api_key_secret, created_at}`; `DELETE /keys/{id}` → 204.
    SA bearer 403s regardless of scope.
  - Source-taxonomy sampling with a valid log API key:
    `GET /monitoring/logs?source=idm-everything&beginTime=...&endTime=...`,
    `source=idm-core`, `source=am-core`, `source=am-authentication`,
    `source=am-access`, `source=am-activity`, `source=idm-activity`,
    `source=idm-config`, and `source=idm-access`.
  - `idm-everything` sample composition: about 99% `idm-core`; raw string
    payloads with no `_id`, no `eventName`, and no user.
  - `am-authentication` join verified against the prod log corpus's
    `prod-logs.json`
    (4,152 am-authentication events) AND cross-checked against AIC's own
    `Journey-Node-History` export (146,159 rows): the per-execution key is the
    **full `trackingIds[0]`** (322 executions, median 19 nodes, 138 with a
    matching tree event). The stripped-base and tree-`_id` joins are WRONG (a
    base spans 3,226 executions / 2,502 users); `transactionId` is per-request.
    See the join-key note above. The sandbox tenant itself has only
    module/service-account logins (no tree/node events) in the synced window, so
    journey extraction is verified against this prod capture, not the sandbox.

### Who-did-it fields and duplicate events — 2026-08-10

Tenant `tenant.example.com`, all calls made live by the
verifying agent via `aic logs query` (the stored api-key pair; the
service-account bearer cannot reach `/monitoring/logs`, so `verify-endpoint.sh`
is not usable here). The `am-access` events were generated by a throwaway
`test_aic_who` script create → update → delete cycle; see `04-scripts.md` for
that side of the audit trail.

- `aic logs sources` → **200** (api-key pair present and valid).
- `/payload/component eq "Script" and /payload/eventName eq "AM-ACCESS-OUTCOME" and /payload/request/operation eq "UPDATE"`,
  `--source am-access` → **1 event**; `payload.userId` =
  `id=a0000001-…,ou=user,ou=am-config`, identical to the script's
  `lastModifiedBy`.
- `/payload/component eq "Script"` alone over the same window → **58 events**.
  The `eventName × operation × status` cross-tab: 14 `ATTEMPT|QUERY`, 12
  `ATTEMPT|READ`, 2 `ATTEMPT|CREATE`, 1 `ATTEMPT|UPDATE` (all with no
  `response.status`), against 14 `OUTCOME|QUERY|SUCCESSFUL`, 10
  `OUTCOME|READ|SUCCESSFUL`, 2 `OUTCOME|READ|FAILED`, 1
  `OUTCOME|CREATE|SUCCESSFUL`, 1 `OUTCOME|CREATE|FAILED`, 1
  `OUTCOME|UPDATE|SUCCESSFUL`.
- The `CREATE|FAILED` event carries `statusCode: "412"`,
  `detail.reason: "Script with UUID … already exist in realm /alpha"` and the
  **same `transactionId`** as the `UPDATE|SUCCESSFUL` 30 ms later — one `PUT`,
  two logged operations. The genuine create has a non-null
  `response.detail.revision`; the update's is `null`.
- Adding `and /payload/http/request/path co "<script-id>"` → **14 events**, all
  for that id: server-side `co` on the path confirmed. Re-run after the delete
  returned the `DELETE|SUCCESSFUL` event. The same window contains
  `http.request.path` values in three realm-path spellings
  (`/am/json/alpha/scripts`, `/am/json/realms/alpha/scripts`,
  `/am/json/realms/root/realms/alpha/scripts`) for the same collection.
- `/payload/objectId sw "config"`, `--source idm-config`, 24 h → **0 events**;
  `/payload/http/request/path co "openidm/config"`, `--source idm-access`, 24 h
  → **66 events** (39 `READ|GET|SUCCESSFUL`, 11 `UPDATE|PUT|SUCCESSFUL`, 11
  `CREATE|PUT|FAILED`, …). Their payload keys are
  `_id, client, eventName, http, level, request, response, roles, server, source, timestamp, topic, transactionId, userId`
  — `eventName: "access"`, no `component`, `userId` a bare uuid, plus `roles`.

### Payload shape, ordering, and range boundaries — 2026-09-10

Tenant `tenant.example.com`, queried live through the stored log API key (the
bearer-only `verify-endpoint.sh` cannot authenticate to `/monitoring/logs`):

- A 15-second `am-everything,idm-everything` range returned 2,034 events over
  three pages: 86 object payloads and 1,948 raw-string payloads. Every event had
  the documented top-level string `timestamp`.
- The three-page response was already ascending by top-level `timestamp`, with
  no adjacent descents, including across page boundaries. This sample does not
  reproduce the earlier report of out-of-order transaction results; consumers
  should still sort a page before presenting it.
- Two adjacent `am-core` queries sharing an exact event timestamp returned that
  event once: in the left `(beginTime, endTime]` window only. This confirms the
  range-boundary behavior documented above.

## Source citations

- frodo-lib: `src/api/cloud/LogApi.ts`.
- Ping docs:
  <https://docs.pingidentity.com/pingoneaic/latest/tenants/audit-debug-logs-pull.html>

## See also

- [`docs/logs-store.md`](../logs-store.md) — local DuckDB sync/search/compact
  and journey rollup implementation details.
