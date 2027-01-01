// Overlay for AM's OAUTH2_ACCESS_TOKEN_MODIFICATION context (next-gen),
// appended to the shared prelude for a case whose `context` names
// it, after context-common.cjs, whose shared view helpers (__rhinoLocalCtx*)
// it configures with its fault prefix. Same Rhino 1.7.14
// restrictions as runtime.cjs: no let, no top-level const, no shorthand, no
// Map/Set/Symbol.
//
// Every behaviour here was measured live on 2026-11-10 against a sandbox
// tenant with a stateless client_credentials token
// (docs/api/12-script-bindings-matrix.md, "Access-token modification").
// Anything the measurement did not reach is a named harness fault
// (`oauth2-token-unmeasured/<binding>.<member>`), never a guess; see
// docs/rhino-local-gaps.md.

var __rhinoLocalAt = {
  initial: null,
  state: null,
  refusal: null,
  scopeRemoved: false,
};

// Globals the context does not bind (typeof "undefined" on AIC, measured).
var __rhinoLocalAtUnbound = [
  "nodeState", "action", "callbacksBuilder", "callbacks", "sharedState", "transientState", "requestHeaders",
  "requestParameters", "requestCookies", "existingSession", "cacheManager", "journey", "samlApplication",
  "oauthApplication", "locales", "resumedFromSuspend", "outcome", "idRepository", "session",
];

var __rhinoLocalAtClass = "org.forgerock.oauth2.core.scripting.AccessTokenScriptWrapper";

// Claims AM writes itself. Overwriting one is unmeasured, except
// setField("aud"), measured 2026-11-14 and 2027-01-01: a string, an array of
// strings (an empty one is issued as `[]`), or null (which removes the claim). setFields of aud stays
// unmeasured, and there is no removeField.
var __rhinoLocalAtReserved = [
  "aud", "auditTrackingId", "authGrantId", "auth_time", "client_id", "cts", "exp", "expires_in", "grant_type", "iat",
  "iss", "jti", "nbf", "realm", "scope", "sub", "subname", "tokenName", "token_type", "nonce", "auth_level", "claims",
  "act", "may_act", "permissions", "cnf",
];

__rhinoLocalCtx.prefix = "oauth2-token-unmeasured";
// accessToken.getGrantType() values whose identity is the resource-owner user
// and persists on store(), each measured on AIC.
var __rhinoLocalAtUserGrants = [
  "password",
  "authorization_code",
  "refresh_token",
  "token",
  "urn:ietf:params:oauth:grant-type:device_code",
  "urn:ietf:params:oauth:grant-type:jwt-bearer",
];
var __rhinoLocalAtExchangeGrant = "urn:ietf:params:oauth:grant-type:token-exchange";
__rhinoLocalCtx.noun = "access-token modification";

// The issued aud claim lives in the field map, so expect.accessToken.fields
// is how a case asserts it. A one-element audience is the client-id string;
// several elements are the array; none leaves the claim absent.
function __rhinoLocalAtInstallAudience(token) {
  var audience = token.audience;
  var copy = [];
  var i;
  if (Object.prototype.hasOwnProperty.call(token.fields, "aud")) {
    return;
  }
  if (audience.length === 1 && typeof audience[0] === "string") {
    Object.defineProperty(token.fields, "aud", {
      value: audience[0], enumerable: true, configurable: true, writable: true,
    });
    return;
  }
  if (audience.length < 2) {
    return;
  }
  for (i = 0; i < audience.length; i += 1) {
    if (typeof audience[i] !== "string") {
      return;
    }
    copy.push(audience[i]);
  }
  Object.defineProperty(token.fields, "aud", {
    value: copy, enumerable: true, configurable: true, writable: true,
  });
}

function __rhinoLocalAtSetAudience(value) {
  var copy = [];
  var i;
  if (value === null) {
    delete __rhinoLocalAt.state.fields.aud;
    return;
  }
  if (typeof value === "string") {
    Object.defineProperty(__rhinoLocalAt.state.fields, "aud", {
      value: value, enumerable: true, configurable: true, writable: true,
    });
    return;
  }
  if (!Array.isArray(value)) {
    throw __rhinoLocalCtxUnmeasured("accessToken.setField(\"aud\", …)",
      "with a value that is not a string, an array of strings, or null");
  }
  for (i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") {
      throw __rhinoLocalCtxUnmeasured("accessToken.setField(\"aud\", …)", "with a non-string audience");
    }
    copy.push(value[i]);
  }
  Object.defineProperty(__rhinoLocalAt.state.fields, "aud", {
    value: copy, enumerable: true, configurable: true, writable: true,
  });
}

// getAudience follows the current aud claim: a string is a one-element list,
// an array is its elements, and a missing claim is an empty list.
function __rhinoLocalAtAudience(fields) {
  var aud;
  if (!Object.prototype.hasOwnProperty.call(fields, "aud")) {
    return [];
  }
  aud = fields.aud;
  if (typeof aud === "string") {
    return [aud];
  }
  if (Array.isArray(aud)) {
    return aud.slice();
  }
  throw __rhinoLocalCtxUnmeasured("accessToken.getAudience()",
    "when the aud claim is not a string or an array of strings");
}

// aud is a JWT claim and not a custom field (measured: getCustomFields is
// subname and expires_in). Compare and render the map without it, so an
// aud-only write does not look like a custom-field change.
function __rhinoLocalAtCustomFields(fields) {
  var out = {};
  var keys = Object.keys(fields);
  var i;
  for (i = 0; i < keys.length; i += 1) {
    if (keys[i] === "aud") {
      continue;
    }
    Object.defineProperty(out, keys[i], {
      value: fields[keys[i]], enumerable: true, configurable: true, writable: true,
    });
  }
  return out;
}

function __rhinoLocalAtSetField(name, value, method) {
  if (typeof name !== "string") {
    throw __rhinoLocalCtxUnmeasured("accessToken." + method + "()", "with a " + typeof name + " field name");
  }
  if (__rhinoLocalAtReserved.indexOf(name) !== -1) {
    throw __rhinoLocalCtxUnmeasured("accessToken." + method + "(" + JSON.stringify(name) + ", …)",
      "overwriting a claim AM sets itself");
  }
  if (value === null) {
    // Measured: setField(k, null) leaves the claim absent.
    delete __rhinoLocalAt.state.fields[name];
    return;
  }
  if (!__rhinoLocalCtxJsonSafe(value, false)) {
    throw __rhinoLocalCtxUnmeasured("accessToken." + method + "()",
      "with a value that is not a string, finite number, boolean, array or plain object (or one holding null)");
  }
  Object.defineProperty(__rhinoLocalAt.state.fields, name, {
    value: __rhinoLocalCtxCopy(value), enumerable: true, configurable: true, writable: true,
  });
}

function __rhinoLocalAtScopeFromArgument(value) {
  var out = [];
  var i;
  var items = __rhinoLocalListItems(value);
  if (items === null && Array.isArray(value)) {
    items = value;
  }
  if (items === null) {
    throw __rhinoLocalCtxUnmeasured("accessToken.setScope(" + __rhinoLocalArgShape([value]) + ")");
  }
  for (i = 0; i < items.length; i += 1) {
    if (typeof items[i] !== "string") {
      throw __rhinoLocalCtxUnmeasured("accessToken.setScope()", "with a non-string scope");
    }
    if (out.indexOf(items[i]) === -1) {
      out.push(items[i]);
    }
  }
  return out;
}

function __rhinoLocalAtTokenState(seed) {
  return {
    fields: seed.fields,
    responseFields: {},
    scope: seed.scope,
    expiryTime: seed.expiryTime,
    nonce: seed.nonce,
    authLevel: seed.authLevel,
    claims: seed.claims,
    act: seed.act,
    mayAct: seed.mayAct,
    permissions: null,
  };
}

// getField of a claim of AM's own, on the token of a code exchange or a
// refresh, whose claims the journey emulator knows (measured 2026-12-29).
// `held` is {values, scope}: the claims by name, and the class of the set
// that getField("scope") hands over, which the class shutter refuses.
function __rhinoLocalAtHeld(held, name) {
  var slots = { nonce: "nonce", auth_level: "authLevel", act: "act", may_act: "mayAct", permissions: "permissions", claims: "claims" };
  var own = Object.prototype.hasOwnProperty;
  var slot = own.call(slots, name) ? slots[name] : null;
  if (name === "scope") {
    throw __rhinoLocalShutterError(held.scope);
  }
  if (slot !== null) {
    if (JSON.stringify(__rhinoLocalAt.state[slot]) !== JSON.stringify(__rhinoLocalAt.initial[slot])) {
      throw __rhinoLocalCtxUnmeasured("accessToken.getField(" + JSON.stringify(name) + ")", "after it was set");
    }
    return __rhinoLocalClone(__rhinoLocalAt.state[slot]);
  }
  if (own.call(held.values, name)) {
    return held.values[name];
  }
  // A removed aud reads null (measured 2026-11-14).
  if (name !== "aud" && __rhinoLocalAtReserved.indexOf(name) !== -1) {
    throw __rhinoLocalCtxUnmeasured("accessToken.getField(" + JSON.stringify(name) + ")", "a claim AM sets itself");
  }
  return null;
}

// getCustomFields() as text. A claim carried over from the refresh token was
// JSON, whose numbers Java holds as doubles; expires_in is an Integer.
function __rhinoLocalAtRenderFields(fields, carried) {
  return "{ " + Object.keys(fields).map(function (name) {
    return JSON.stringify(name) + ": " + (carried.indexOf(name) === -1
      ? __rhinoLocalCtxRenderValue(fields[name]) : __rhinoLocalJavaMapString(fields[name]));
  }).join(", ") + " }";
}

function __rhinoLocalAtBuildToken(seed) {
  var cls = __rhinoLocalAtClass;
  var token = {};
  var state = function () {
    return __rhinoLocalAt.state;
  };
  var m = function (name, arity, fn) {
    // Measured 2026-11-10: setField/getField at the wrong count are Rhino's
    // ordinary overload refusal. Every other count is a named fault.
    __rhinoLocalCtxMethod(token, "accessToken", cls, name, arity, fn, name === "setField" || name === "getField");
  };
  // Getters a script cannot change.
  m("getRealm", 0, function () {
    return seed.realm;
  });
  m("getClientId", 0, function () {
    return seed.clientId;
  });
  m("getResourceOwnerId", 0, function () {
    return seed.resourceOwnerId;
  });
  m("getGrantType", 0, function () {
    return seed.grantType;
  });
  m("getTokenType", 0, function () {
    return seed.tokenType;
  });
  m("getTokenName", 0, function () {
    return seed.tokenName;
  });
  m("getTokenId", 0, function () {
    return seed.tokenId;
  });
  m("getAuditTrackingId", 0, function () {
    return seed.auditTrackingId;
  });
  m("getAuthGrantId", 0, function () {
    return seed.authGrantId;
  });
  m("getAuthTimeSeconds", 0, function () {
    return seed.authTimeSeconds;
  });
  m("getAudience", 0, function () {
    return __rhinoLocalCtxList(__rhinoLocalAtAudience(state().fields));
  });
  m("getExpiryTime", 0, function () {
    return state().expiryTime;
  });
  m("isExpired", 0, function () {
    if (state().expiryTime <= Date.now()) {
      throw __rhinoLocalCtxUnmeasured("accessToken.isExpired()", "on a token whose expiry has passed");
    }
    return false;
  });
  m("getScope", 0, function () {
    if (__rhinoLocalAt.scopeRemoved) {
      throw __rhinoLocalCtxUnmeasured("accessToken.getScope()", "after removeScopes()");
    }
    // Measured: the next-gen list is immutable, and add() throws "null".
    return __rhinoLocalCtxList(state().scope.slice(), true);
  });
  m("setScope", 1, function (value) {
    state().scope = __rhinoLocalAtScopeFromArgument(value);
    __rhinoLocalAt.scopeRemoved = false;
    return undefined;
  });
  m("removeScopes", 0, function () {
    // Measured: the script returns, and AM then fails the
    // token request with a 500 server_error.
    __rhinoLocalAt.scopeRemoved = true;
    __rhinoLocalAt.refusal = 'Cannot invoke "java.util.Collection.size()" because "c" is null';
    state().scope = [];
    return undefined;
  });
  m("setExpiryTime", 1, function (ms) {
    if (typeof ms !== "number" || ms % 1 !== 0) {
      throw __rhinoLocalCtxUnmeasured("accessToken.setExpiryTime(" + __rhinoLocalArgShape(arguments) + ")");
    }
    state().expiryTime = ms;
    return undefined;
  });
  m("setField", 2, function (name, value) {
    if (name === "aud") {
      __rhinoLocalAtSetAudience(value);
      return undefined;
    }
    __rhinoLocalAtSetField(name, value, "setField");
    return undefined;
  });
  m("setFields", 1, function (fields) {
    var keys;
    var i;
    if (!__rhinoLocalCtxIsJsonObject(fields)) {
      throw __rhinoLocalCtxUnmeasured("accessToken.setFields(" + __rhinoLocalArgShape(arguments) + ")");
    }
    keys = Object.keys(fields);
    for (i = 0; i < keys.length; i += 1) {
      if (fields[keys[i]] === null) {
        throw __rhinoLocalCtxUnmeasured("accessToken.setFields()", "with a null value");
      }
    }
    for (i = 0; i < keys.length; i += 1) {
      __rhinoLocalAtSetField(keys[i], fields[keys[i]], "setFields");
    }
    return undefined;
  });
  m("getField", 1, function (name) {
    if (typeof name !== "string") {
      throw __rhinoLocalCtxUnmeasured("accessToken.getField(" + __rhinoLocalArgShape(arguments) + ")");
    }
    var value = Object.prototype.hasOwnProperty.call(state().fields, name) ? __rhinoLocalClone(state().fields[name])
      : seed.held === null ? null : __rhinoLocalAtHeld(seed.held, name);
    // Measured 2026-12-27: getField reads the token's own claim (600), where
    // getCustomFields shows the seconds left (599).
    return name === "expires_in" && typeof value === "number" ? value + 1 : value;
  });
  m("getCustomFields", 0, function () {
    var fields = __rhinoLocalAtCustomFields(state().fields);
    var initial = __rhinoLocalAtCustomFields(__rhinoLocalAt.initial.fields);
    var untouched = JSON.stringify(fields) === JSON.stringify(initial);
    return __rhinoLocalCtxMap("accessToken.getCustomFields()", Object.keys(fields), function () {
      throw __rhinoLocalCtxUnmeasured("accessToken.getCustomFields()", "entry values");
    }, untouched ? function () {
      return __rhinoLocalAtRenderFields(fields, seed.carried);
    } : null);
  });
  m("setNonce", 1, function (value) {
    if (typeof value !== "string") {
      throw __rhinoLocalCtxUnmeasured("accessToken.setNonce(" + __rhinoLocalArgShape(arguments) + ")");
    }
    state().nonce = value;
    return undefined;
  });
  m("getNonce", 0, function () {
    return state().nonce === null ? null : state().nonce;
  });
  m("setClaims", 1, function (value) {
    if (typeof value !== "string") {
      throw __rhinoLocalCtxUnmeasured("accessToken.setClaims(" + __rhinoLocalArgShape(arguments) + ")");
    }
    state().claims = value;
    return undefined;
  });
  m("getClaims", 0, function () {
    return state().claims === null ? null : state().claims;
  });
  m("setAuthLevel", 1, function (value) {
    if (typeof value !== "number" || value % 1 !== 0) {
      throw __rhinoLocalCtxUnmeasured("accessToken.setAuthLevel(" + __rhinoLocalArgShape(arguments) + ")");
    }
    state().authLevel = value;
    return undefined;
  });
  m("getAuthLevel", 0, function () {
    var level = state().authLevel;
    if (level === null) {
      return null;
    }
    return level;
  });
  m("addExtraData", 2, function (name, value) {
    if (typeof name !== "string" || typeof value !== "string") {
      throw __rhinoLocalCtxUnmeasured("accessToken.addExtraData(" + __rhinoLocalArgShape(arguments) + ")");
    }
    Object.defineProperty(state().responseFields, name, { value: value, enumerable: true, configurable: true, writable: true });
    return undefined;
  });
  ["setAct", "setMayAct", "setPermissions"].forEach(function (name) {
    var key = name === "setAct" ? "act" : name === "setMayAct" ? "mayAct" : "permissions";
    m(name, 1, function (value) {
      if (!__rhinoLocalCtxIsJsonObject(value) || !__rhinoLocalCtxJsonSafe(value, false)) {
        throw __rhinoLocalCtxUnmeasured("accessToken." + name + "(" + __rhinoLocalArgShape(arguments) + ")");
      }
      state()[key] = __rhinoLocalCtxCopy(value);
      return undefined;
    });
  });
  m("addExtraJsonData", 2, function (name, value) {
    if (typeof name !== "string" || typeof value !== "string") {
      throw __rhinoLocalCtxUnmeasured("accessToken.addExtraJsonData(" + __rhinoLocalArgShape(arguments) + ")");
    }
    // Measured: the response body carries the string as given, not parsed.
    Object.defineProperty(state().responseFields, name, { value: value, enumerable: true, configurable: true, writable: true });
    return undefined;
  });
  ["getAct", "getMayAct", "getPermissions", "getConfirmationKey"].forEach(function (name) {
    var key = name === "getAct" ? "act" : name === "getMayAct" ? "mayAct" : name === "getPermissions" ? "permissions" : null;
    m(name, 0, function () {
      var value = key === null ? null : state()[key];
      if (value === null) {
        return null;
      }
      if (JSON.stringify(value) !== JSON.stringify(__rhinoLocalAt.initial[key])) {
        throw __rhinoLocalCtxUnmeasured("accessToken." + name + "()", "after it was set");
      }
      // Carried over from the refresh token (measured 2026-12-29): a Java map.
      return __rhinoLocalAsJavaMap(__rhinoLocalClone(value));
    });
  });
  m("getResourceOwner", 0, function () {
    throw __rhinoLocalCtxUnmeasured("accessToken.getResourceOwner()", "(a ResourceOwnerScriptWrapper on AIC)");
  });
  __rhinoLocalCtxFaulting(token, "accessToken", [
    "toMap", "getTokenInfo", "removeAuditTrackingId", "removeAuthGrantId", "removeAuthLevel", "removeAuthTime",
    "removeClaims", "removeClientId", "removeConfirmationKey", "removeGrantType", "removeNonce", "removePermissions",
    "removeRealm", "removeResourceOwnerId", "removeTokenName", "removeTokenType", "setAuditTrackingId",
    "setAuthGrantId", "setAuthTime", "setClientId", "setConfirmationKey", "setGrantType", "setId", "setRealm",
    "setResourceOwnerId", "setTokenName", "setTokenType",
  ].concat(__rhinoLocalCtxObjectMethods));
  __rhinoLocalCtxToJSON(token, "accessToken");
  // Its Java tag is unmeasured (Sol ctx r2 P2-5).
  __rhinoLocalCtxTag(token, null, "accessToken");
  // removeField is absent (measured 2026-11-14): the engine's TypeError, and
  // typeof stays "undefined". Rhino's own missing-call error stringifies the
  // target, and this view's toString is an unmeasured fault, so that one name
  // raises the TypeError here. Every other missing call still stringifies.
  __rhinoLocalHide(token, "__noSuchMethod__", function (name) {
    if (name === "removeField") {
      throw new TypeError("Cannot find function removeField");
    }
    throw new TypeError("Cannot find function " + name + " in object " + String(this) + ".");
  });
  return __rhinoLocalCtxWatch(token, "accessToken");
}

function __rhinoLocalAtDefaults(given) {
  var at = given.accessToken || {};
  var clientId = at.clientId !== undefined ? at.clientId : "test-client";
  var owner = at.resourceOwnerId !== undefined ? at.resourceOwnerId : clientId;
  var tokenRealm = at.realm !== undefined ? at.realm : given.realm !== undefined ? given.realm : "/alpha";
  var auth = at.authTimeSeconds !== undefined ? at.authTimeSeconds : Math.floor(Date.now() / 1000);
  var scope = at.scope !== undefined ? at.scope.slice() : [];
  var token = {
    clientId: clientId,
    resourceOwnerId: owner,
    grantType: at.grantType !== undefined ? at.grantType : "client_credentials",
    realm: tokenRealm,
    scope: scope,
    audience: at.audience !== undefined ? at.audience.slice() : [clientId],
    tokenName: at.tokenName !== undefined ? at.tokenName : "access_token",
    tokenType: at.tokenType !== undefined ? at.tokenType : "Bearer",
    authTimeSeconds: auth,
    expiryTime: at.expiryTime !== undefined ? at.expiryTime : auth * 1000 + 3600000,
    fields: at.fields !== undefined ? __rhinoLocalCtxCopy(at.fields) : { subname: owner, expires_in: 3599 },
    nonce: at.nonce !== undefined ? at.nonce : null,
    authLevel: at.authLevel !== undefined ? at.authLevel : null,
    claims: at.claims !== undefined ? at.claims : null,
    act: at.act !== undefined ? __rhinoLocalCtxCopy(at.act) : null,
    mayAct: at.mayAct !== undefined ? __rhinoLocalCtxCopy(at.mayAct) : null,
    held: at.held !== undefined ? at.held : null,
    carried: at.carried !== undefined ? at.carried : [],
    tokenId: at.tokenId !== undefined ? at.tokenId : "rhino-local-token-id",
    auditTrackingId: at.auditTrackingId !== undefined ? at.auditTrackingId : "rhino-local-audit-tracking-id",
    authGrantId: at.authGrantId !== undefined ? at.authGrantId : "rhino-local-auth-grant-id",
  };
  __rhinoLocalAtInstallAudience(token);
  var id = given.identity || {};
  var name = id.name !== undefined ? id.name : owner;
  var bareRealm = String(tokenRealm).replace(/^\//, "") || "root";
  var identity = {
    name: name,
    universalId: id.universalId !== undefined
      ? id.universalId
      : "id=" + name + ",ou=agentonly,o=" + bareRealm + ",ou=services,ou=am-config",
    exists: id.exists !== undefined ? id.exists : true,
    attributes: id.attributes !== undefined ? __rhinoLocalCtxCopy(id.attributes) : {},
  };
  var c = given.client || {};
  var client = {
    clientId: c.clientId !== undefined ? c.clientId : clientId,
    allowedGrantTypes: c.allowedGrantTypes !== undefined ? c.allowedGrantTypes.slice() : ["CLIENT_CREDENTIALS"],
    allowedScopes: c.allowedScopes !== undefined ? c.allowedScopes.slice() : scope.slice(),
    allowedResponseTypes: c.allowedResponseTypes !== undefined ? c.allowedResponseTypes.slice() : [],
    customProperties: c.customProperties !== undefined ? __rhinoLocalCtxCopy(c.customProperties) : {},
    redirectUris: c.redirectUris !== undefined ? c.redirectUris.slice() : [],
  };
  var r = given.request || {};
  var params = {
    grant_type: [token.grantType],
    scope: [scope.join(" ")],
    client_id: [clientId],
  };
  // Implicit: getGrantType() is "token" and the /authorize request carries no
  // grant_type parameter (measured 2026-11-28).
  if (token.grantType === "token") {
    delete params.grant_type;
  }
  if (scope.length === 0) {
    delete params.scope;
  }
  var request = {
    params: r.params !== undefined ? __rhinoLocalCtxCopy(r.params) : params,
    headers: r.headers !== undefined ? __rhinoLocalCtxCopy(r.headers) : {},
    uri: r.uri !== undefined
      ? r.uri
      : "https://tenant.example.com/am/oauth2/realms/root/realms/" + bareRealm + "/access_token",
  };
  return {
    token: token,
    identity: identity,
    client: client,
    request: request,
    scopes: given.scopes !== undefined ? given.scopes.slice() : scope.slice(),
  };
}

// Runs after __rhinoLocalSeed, on the same seed object.
function __rhinoLocalSeedAccessToken(given) {
  given = given || {};
  __rhinoLocalCtxBegin();
  var i;
  for (i = 0; i < __rhinoLocalAtUnbound.length; i += 1) {
    delete __rhinoLocalTop[__rhinoLocalAtUnbound[i]];
  }
  var d = __rhinoLocalAtDefaults(given);
  __rhinoLocalAt.refusal = null;
  __rhinoLocalAt.scopeRemoved = false;
  __rhinoLocalAt.state = __rhinoLocalAtTokenState(d.token);
  __rhinoLocalAt.initial = __rhinoLocalClone(__rhinoLocalAt.state);
  if (given.realm === undefined) {
    realm = d.token.realm;
  }
  accessToken = __rhinoLocalAtBuildToken(d.token);
  // Only these grants establish the identity kind: client_credentials is
  // the client's agent; the user grants are the resource owner, each measured
  // persisting on store() (password 2026-11-14, the others 2026-11-28; the
  // strings are what getGrantType() returned). Token exchange is the subject
  // token's owner, so the case names it (measured 2026-11-28: a user subject
  // persists, a client subject is that client's agent). SAML2 bearer, CIBA
  // and UMA need their own evidence.
  var exchangeSubject = given.accessToken && given.accessToken.exchangeSubject;
  identity = __rhinoLocalCtxBuildIdentity(d.identity, {
    writes: true,
    kind: d.token.grantType === "client_credentials" ? "agent"
      : __rhinoLocalAtUserGrants.indexOf(d.token.grantType) >= 0 ? "user"
      : d.token.grantType === __rhinoLocalAtExchangeGrant && exchangeSubject === "user" ? "user"
      : d.token.grantType === __rhinoLocalAtExchangeGrant && exchangeSubject === "client" ? "agent"
      : null,
  });
  if (d.token.grantType === "authorization_code") {
    session = __rhinoLocalCtxSeedSession((given.accessToken || {}).sessionProperties, given.sessionOwned || [],
      "given.accessToken.sessionProperties");
  }
  scopes = __rhinoLocalCtxBuildScopes(d.scopes);
  requestProperties = __rhinoLocalCtxBuildRequest(d.request, d.token.realm, null);
  clientProperties = __rhinoLocalCtxBuildClient(d.client, null);
  __rhinoLocalCtxSeal();
}

// What an exchange in the journey emulator does with the token
// (java/AmHostBridge.java, harvestConfig).
function __rhinoLocalJourneyAccessToken() {
  __rhinoLocalCtxAudit();
  return JSON.stringify({ final: __rhinoLocalAt.state, refusal: __rhinoLocalAt.refusal });
}

function __rhinoLocalHarvestAccessToken() {
  __rhinoLocalCtxAudit();
  var effects = JSON.parse(__rhinoLocalHarvest());
  __rhinoLocalCtxHarvestSession(effects);
  // The context decides no outcome; a script that assigns `outcome` assigns
  // an ordinary variable.
  effects.outcome = null;
  effects.discardedOutcome = null;
  effects.accessToken = {
    initial: __rhinoLocalAt.initial,
    final: __rhinoLocalClone(__rhinoLocalAt.state),
    refusal: __rhinoLocalAt.refusal,
  };
  return JSON.stringify(effects);
}

var accessToken;
var identity;
var session;
var scopes;
var requestProperties;
var clientProperties;
