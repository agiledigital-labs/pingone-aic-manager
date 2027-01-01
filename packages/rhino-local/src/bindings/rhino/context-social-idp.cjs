// Overlay for AM's two social login hooks (next-gen): the social identity
// provider's `transform` script (SOCIAL_IDP_PROFILE_TRANSFORMATION), which
// turns the provider's `rawProfile` into the normalised one, and the
// SocialProviderHandlerNodeV2's own script (SOCIAL_PROVIDER_HANDLER_NODE),
// which turns `normalizedProfile` into the node's objectAttributes. Appended
// to the shared prelude for a case whose `context` names one, after
// context-common.cjs. Same Rhino 1.7.14 restrictions as runtime.cjs: no let,
// no top-level const, no shorthand, no Map/Set/Symbol.
//
// Every behaviour here was measured live on 2026-11-10 and 2027-01-01 against
// a sandbox tenant, by driving a headless social login (an OAuth2 client in
// one realm as the provider, a journey in the other)
// (docs/api/12-script-bindings-matrix.md, "Social IdP profile
// transformation" and "Social provider handler node"). Anything the
// measurement did not reach is a named harness fault
// (`social-idp-unmeasured/…`, `social-handler-unmeasured/…`), never a guess;
// see docs/rhino-local-gaps.md.
//
// The script's result is the value it evaluates to. The runner hands that
// completion value to the context's harvest (the job's `completionHarvest`),
// so the author's source runs with nothing appended.

var __rhinoLocalSocial = {
  handler: false,
  // Why the node cannot store what the handler returns, whatever that is.
  refusal: null,
};

// Globals neither hook binds (typeof "undefined" on AIC, measured).
// existingSession is in the descriptor but is a ReferenceError at runtime
// (measured). Each hook also lacks the other's profile.
var __rhinoLocalSocialUnbound = [
  "action", "callbacksBuilder", "requestCookies", "existingSession", "journey", "samlApplication",
  "oauthApplication", "locales", "resumedFromSuspend", "outcome", "idRepository", "accessToken", "identity",
  "session", "claims", "scopes", "sharedState", "transientState", "callbacks",
];

// --- Defaults and seed -----------------------------------------------------------

// Runs after __rhinoLocalSeed, on the same seed object.
function __rhinoLocalSeedSocialHook(given, handler) {
  given = given || {};
  var s = given.socialIdp || {};
  __rhinoLocalSocial.handler = handler;
  __rhinoLocalSocial.refusal = null;
  __rhinoLocalCtx.prefix = handler ? "social-handler-unmeasured" : "social-idp-unmeasured";
  __rhinoLocalCtx.noun = handler ? "social provider handler node" : "social IdP profile transformation";
  __rhinoLocalCtxBegin();
  __rhinoLocalCtxUnbind(__rhinoLocalSocialUnbound.concat(handler ? "rawProfile" : "normalizedProfile"));
  if (given.realm === undefined) {
    realm = "/alpha";
  }
  selectedIdp = s.selectedIdp !== undefined ? s.selectedIdp : "rhino-local-idp";
  __rhinoLocalSocialNodeState(selectedIdp);
  var loggerName = "scripts." +
    (handler ? "SOCIAL_PROVIDER_HANDLER_NODE" : "SOCIAL_IDP_PROFILE_TRANSFORMATION_NEXT_GEN") + "." +
    __rhinoLocal.loggerScriptId + ".(" + scriptName + ")";
  __rhinoLocalHide(logger, "getName", function () {
    return loggerName;
  });
  // Measured: rawProfile is a Java map. normalizedProfile is a plain object
  // when a next-gen transform returned one, and a Java map when it returned
  // rawProfile itself or is a legacy script.
  if (!handler) {
    rawProfile = __rhinoLocalJavaJson(s.rawProfile !== undefined ? s.rawProfile : {});
  } else if (s.normalizedProfileType === "map") {
    normalizedProfile = __rhinoLocalJavaJson(s.normalizedProfile);
  } else {
    normalizedProfile = __rhinoLocalCtxCopy(s.normalizedProfile);
  }
  __rhinoLocalCtxSeal();
}

function __rhinoLocalSeedSocialIdp(given) {
  __rhinoLocalSeedSocialHook(given, false);
}

function __rhinoLocalSeedSocialHandler(given) {
  __rhinoLocalSeedSocialHook(given, true);
}

// Measured: of everything in the journey's state, a hook's nodeState answers
// for `selectedIdp` and `expectProfileInformation` (true) only. A key the hook
// puts reaches the next node and is not readable in the hook, nor by the
// handler script when the transform put it. Both keys are starting values, not
// writes the script made.
function __rhinoLocalSocialNodeState(idp) {
  var visible = {};
  var start = { selectedIdp: idp, expectProfileInformation: true };
  Object.keys(start).forEach(function (key) {
    if (__rhinoLocalHas(__rhinoLocal.transient, key)) {
      visible[key] = __rhinoLocal.transient[key];
    } else {
      if (!__rhinoLocalHas(__rhinoLocal.shared, key)) {
        __rhinoLocal.shared[key] = start[key];
        __rhinoLocal.initialShared[key] = start[key];
      }
      visible[key] = __rhinoLocal.shared[key];
    }
  });
  var lookup = function (name, key) {
    if (!__rhinoLocalHas(visible, key)) {
      return null;
    }
    if (__rhinoLocal.shared[key] !== __rhinoLocal.initialShared[key] ||
      __rhinoLocal.transient[key] !== __rhinoLocal.initialTransient[key]) {
      throw __rhinoLocalCtxUnmeasured("nodeState." + name + "(" + JSON.stringify(key) + ")", "(after the script wrote that key)");
    }
    return visible[key];
  };
  ["get", "getObject"].forEach(function (name) {
    __rhinoLocalHide(nodeState, name, function (key) {
      __rhinoLocalExpectArity("nodeState." + name, arguments, 1);
      return lookup(name, String(key));
    });
  });
  __rhinoLocalHide(nodeState, "isDefined", function (key) {
    __rhinoLocalExpectArity("nodeState.isDefined", arguments, 1);
    return lookup("isDefined", String(key)) !== null;
  });
  __rhinoLocalHide(nodeState, "remove", function () {
    throw __rhinoLocalCtxUnmeasured("nodeState.remove");
  });
  __rhinoLocalSocialGuardObjectAttributes();
  // Measured: the context's class shutter refuses the Java set keys() builds.
  __rhinoLocalHide(nodeState, "keys", function () {
    throw __rhinoLocalShutterError("java.util.HashSet");
  });
}

// objectAttributes is the node's own key. Measured for the handler script
// only: after it puts one the node fails the journey, and one it merges is
// overwritten while the rest of the merge is kept.
function __rhinoLocalSocialGuardObjectAttributes() {
  var key = "objectAttributes";
  ["putShared", "putTransient"].forEach(function (name) {
    var original = nodeState[name];
    __rhinoLocalHide(nodeState, name, function (target) {
      if (arguments.length === 2 && String(target) === key) {
        if (!__rhinoLocalSocial.handler) {
          throw __rhinoLocalCtxUnmeasured("nodeState." + name + "(\"objectAttributes\")");
        }
        __rhinoLocalSocial.refusal = "called nodeState." + name + "(\"objectAttributes\", …)";
        return nodeState;
      }
      return original.apply(nodeState, arguments);
    });
  });
  ["mergeShared", "mergeTransient"].forEach(function (name) {
    var original = nodeState[name];
    __rhinoLocalHide(nodeState, name, function (object) {
      var rest;
      if (arguments.length !== 1 || !__rhinoLocalCtxIsPlainRecord(object) || !__rhinoLocalHas(object, key)) {
        return original.apply(nodeState, arguments);
      }
      if (!__rhinoLocalSocial.handler || name !== "mergeShared") {
        throw __rhinoLocalCtxUnmeasured("nodeState." + name + "({objectAttributes})");
      }
      rest = {};
      Object.keys(object).forEach(function (field) {
        if (field !== key) {
          __rhinoLocalSetOwn(rest, field, object[field]);
        }
      });
      return original.call(nodeState, rest);
    });
  });
}

// --- Harvest ---------------------------------------------------------------------

// One value of the returned map, as the node's state holds it. Measured:
// strings, numbers (AM keeps them as doubles), booleans, null, undefined
// (becomes null), arrays and objects of those at any depth, and a Java list or
// map read from the hook's own profile.
function __rhinoLocalSocialFromJs(value, path) {
  var out;
  var i;
  var pairs = null;
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!isFinite(value)) {
      throw __rhinoLocalCtxUnmeasured("result" + path, "(a non-finite number)");
    }
    return value;
  }
  var items = Array.isArray(value) ? value : __rhinoLocalListItems(value);
  if (items !== null) {
    out = [];
    for (i = 0; i < items.length; i += 1) {
      out.push(__rhinoLocalSocialFromJs(items[i], path + "[" + i + "]"));
    }
    return out;
  }
  pairs = __rhinoLocalJavaEntries(value);
  if (pairs === null && __rhinoLocalCtxIsPlainRecord(value)) {
    pairs = Object.keys(value).map(function (key) {
      return [key, value[key]];
    });
  }
  if (pairs !== null) {
    out = {};
    for (i = 0; i < pairs.length; i += 1) {
      __rhinoLocalSetOwn(out, pairs[i][0], __rhinoLocalSocialFromJs(pairs[i][1], path + "." + pairs[i][0]));
    }
    return out;
  }
  throw __rhinoLocalCtxUnmeasured("result" + path, "(" + __rhinoLocalArgShape([value]) +
    "; only strings, finite numbers, booleans, arrays and plain or Java maps were measured)");
}

function __rhinoLocalSocialRefusal(what) {
  return {
    returned: "none",
    profile: null,
    refusal: (__rhinoLocalSocial.handler ? "the handler script " : "the transformation ") + what +
      "; AM fails the journey (401 Login failure)",
  };
}

// Measured for both hooks: only a map, script or Java, is accepted.
function __rhinoLocalSocialResult(completion) {
  var kind = null;
  if (completion === undefined || completion === null) {
    kind = String(completion);
  } else if (typeof completion === "string" || typeof completion === "number" || typeof completion === "boolean") {
    kind = "a " + typeof completion;
  } else if (Array.isArray(completion)) {
    kind = "an array";
  }
  if (kind !== null) {
    return __rhinoLocalSocialRefusal("evaluated to " + kind);
  }
  if (__rhinoLocalJavaEntries(completion) === null && !__rhinoLocalCtxIsPlainRecord(completion)) {
    throw __rhinoLocalCtxUnmeasured("result", "(the script evaluated to " + __rhinoLocalArgShape([completion]) +
      "; only undefined, null, a string, a number, a boolean, an array and a plain or Java map were measured)");
  }
  var refusal = __rhinoLocalSocial.handler ? __rhinoLocalSocialHandlerRefusal(completion) || __rhinoLocalSocial.refusal : null;
  if (refusal !== null) {
    return __rhinoLocalSocialRefusal(refusal);
  }
  return { returned: "profile", profile: __rhinoLocalSocialFromJs(completion, ""), refusal: null };
}

// What the handler node does with the map its script returns. Measured: a
// `userName` that is a list or a number fails the journey, and so does an
// `aliasList` that is a string or a Java list (a script array is kept). The
// node stores each name as a path, so `c/d` becomes `{c: {d: …}}`.
function __rhinoLocalSocialHandlerRefusal(result) {
  var pairs = __rhinoLocalJavaEntries(result);
  var fields = {};
  (pairs === null ? Object.keys(result) : pairs).forEach(function (entry) {
    var key = pairs === null ? entry : entry[0];
    if (key.indexOf("/") !== -1) {
      throw __rhinoLocalCtxUnmeasured("result." + key, "(a name holding `/`; AM stores it as a path)");
    }
    __rhinoLocalSetOwn(fields, key, pairs === null ? result[key] : entry[1]);
  });
  var name = __rhinoLocalHas(fields, "userName") ? fields.userName : null;
  if (Array.isArray(name) || typeof name === "number") {
    return "returned a userName that is " + (typeof name === "number" ? "a number" : "a list");
  }
  if (name !== null && name !== undefined && typeof name !== "string") {
    throw __rhinoLocalCtxUnmeasured("result.userName", "(" + __rhinoLocalArgShape([name]) + ")");
  }
  if (__rhinoLocalHas(fields, "aliasList") && !Array.isArray(fields.aliasList)) {
    if (typeof fields.aliasList === "string" || __rhinoLocalListItems(fields.aliasList) !== null) {
      return "returned an aliasList that is " + (typeof fields.aliasList === "string" ? "a string" : "a Java list");
    }
    throw __rhinoLocalCtxUnmeasured("result.aliasList", "(" + __rhinoLocalArgShape([fields.aliasList]) + ")");
  }
  return null;
}

// The same result for a journey, whose bridge harvests the state. A transform's
// Java map is a Java map to the handler script.
function __rhinoLocalJourneySocialHook(completion) {
  __rhinoLocalCtxAudit();
  var result = __rhinoLocalSocialResult(completion);
  result.map = result.profile !== null && __rhinoLocalJavaEntries(completion) !== null;
  return JSON.stringify(result);
}

function __rhinoLocalHarvestSocialHook(completion) {
  __rhinoLocalCtxAudit();
  var result = __rhinoLocalSocialResult(completion);
  var effects = JSON.parse(__rhinoLocalHarvest());
  // The context decides no outcome; a script that assigns `outcome` assigns
  // an ordinary variable.
  effects.outcome = null;
  effects.discardedOutcome = null;
  effects.socialIdp = result;
  return JSON.stringify(effects);
}

var rawProfile;
var normalizedProfile;
var selectedIdp;
