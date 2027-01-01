// Shared view helpers for the non-decision script contexts (OAuth2 access
// token modification, OIDC claims, ...). Appended to the prelude after
// runtime.cjs and before the context's own overlay, and only when a case names
// such a context, so a decision-node case's prelude is byte-for-byte what it
// was. Same Rhino 1.7.14 restrictions as runtime.cjs: no let, no top-level
// const, no shorthand, no Map/Set/Symbol/Proxy.
//
// The rule every helper here keeps: a behaviour is emulated only where a live
// capture measured it. Everything else is a named, tallied harness fault,
// `<prefix>/<binding>.<member>`, where the context's overlay sets `prefix`
// (for example `oauth2-token-unmeasured`). A catchable ordinary error that AIC
// was never seen to throw would let a script's try/catch turn a guess into a
// pass, so the helpers never invent one.

// The top-level scope, so a context seed can remove a global the context does
// not bind: a script that reads one then gets AIC's ReferenceError.
var __rhinoLocalTop = this;

// java/HostOps.java, defined by the runner for the prelude only. Absent under
// the node vm path.
var __rhinoLocalCtxHostOp = typeof __rhinoLocalHostOp !== "undefined" ? __rhinoLocalHostOp : null;

// Set by the context overlay (prefix, noun).
// `views` holds the binding objects whose own properties the harvest audits.
var __rhinoLocalCtx = {
  prefix: "context-unmeasured",
  noun: "script",
  views: [],
  sealed: true,
};

function __rhinoLocalCtxUnmeasured(member, detail) {
  return __rhinoLocalFault(__rhinoLocalCtx.prefix + "/" + member,
    "rhino-local: " + member + (detail ? " " + detail : "") +
      " in the " + __rhinoLocalCtx.noun + " context (next-gen) is unmeasured; docs/api/12-script-bindings-matrix.md lists what was measured");
}

function __rhinoLocalCtxNoMethod(className, name, args) {
  return __rhinoLocalInternalError("Can't find method " + className + "." + name + "(" +
    __rhinoLocalScriptSignature(args) + ").");
}

// Install a method that answers only at its measured argument count. Any
// other count is a named fault, because which overloads a Java method has is
// unknown here. `measuredRefusal` true admits Rhino's ordinary overload error
// for every wrong count, which is what accessToken setField/getField do
// (2026-11-10). May-act's token methods do not use this helper: a refused
// count there is admitted only for the counts the captures record.
function __rhinoLocalCtxMethod(target, label, className, name, arity, fn, measuredRefusal) {
  __rhinoLocalHide(target, name, function () {
    if (arguments.length !== arity) {
      if (measuredRefusal) {
        throw __rhinoLocalCtxNoMethod(className, name, arguments);
      }
      throw __rhinoLocalCtxUnmeasured(label + "." + name + "(" + __rhinoLocalArgShape(arguments) + ")",
        "with " + arguments.length + " argument(s); only " + arity + " was measured");
    }
    return fn.apply(this, arguments);
  });
}

function __rhinoLocalCtxFaulting(target, label, names) {
  var i;
  for (i = 0; i < names.length; i += 1) {
    (function (name) {
      __rhinoLocalHide(target, name, function () {
        throw __rhinoLocalCtxUnmeasured(label + "." + name + "()");
      });
    })(names[i]);
  }
}

var __rhinoLocalCtxObjectMethods = ["toString", "getClass", "hashCode", "equals", "wait", "notify", "notifyAll"];

function __rhinoLocalCtxToJSON(target, label) {
  __rhinoLocalHide(target, "toJSON", function () {
    throw __rhinoLocalCtxUnmeasured("JSON.stringify(" + label + ")");
  });
}

// --- Object.prototype.toString tags -----------------------------------------
//
// A Java object's tag on AIC is `[object JavaObject]` (measured for a
// JsonValue, 2026-11-10). A view carries its tag as a hidden own data property:
// a string where the tag was measured, `{ label }` where it was not, which
// faults. Objects without the key reach the native toString untouched.
var __rhinoLocalTagKey = "__rhinoLocalTag";

function __rhinoLocalCtxTag(target, tag, label) {
  __rhinoLocalHide(target, __rhinoLocalTagKey, tag === null ? { label: label } : tag);
}

(function () {
  "use strict";
  var original = Object.prototype.toString;
  __rhinoLocalHide(Object.prototype, "toString", function toString() {
    if (this !== null && this !== undefined && typeof this === "object") {
      var own;
      try {
        own = Object.getOwnPropertyDescriptor(this, __rhinoLocalTagKey);
      } catch (e) {
        own = undefined;
      }
      if (own !== undefined && "value" in own) {
        if (typeof own.value === "string") {
          return "[object " + own.value + "]";
        }
        if (own.value !== null && typeof own.value === "object" && typeof own.value.label === "string") {
          throw __rhinoLocalCtxUnmeasured("Object.prototype.toString.call(" + own.value.label + ")",
            "(the Java object's tag)");
        }
      }
    }
    return original.call(this);
  });
})();

// --- Mutation audit ----------------------------------------------------------
//
// Rhino 1.7.14 has no Proxy, so adding a key to a view, deleting one, or
// replacing a hidden method cannot be intercepted as it happens. Each binding
// view is snapshotted when built, and the harvest compares: any difference is
// a recorded fault naming the view and the key. Writes to a known entry fault
// at once (its accessor has a faulting setter).
function __rhinoLocalCtxSnapshot(target) {
  var names = Object.getOwnPropertyNames(target);
  var snap = {};
  var i;
  var own;
  for (i = 0; i < names.length; i += 1) {
    own = Object.getOwnPropertyDescriptor(target, names[i]);
    Object.defineProperty(snap, names[i], {
      value: "value" in own ? { value: own.value } : { get: own.get, set: own.set },
      enumerable: true, configurable: true, writable: true,
    });
  }
  return snap;
}

// While a context seed is still installing measured members on a view, its
// snapshot waits for __rhinoLocalCtxSeal, so those members are part of the
// baseline rather than additions. A view made after the seed is snapshotted
// at once.
function __rhinoLocalCtxWatch(target, label) {
  var i;
  for (i = 0; i < __rhinoLocalCtx.views.length; i += 1) {
    if (__rhinoLocalCtx.views[i].target === target) {
      __rhinoLocalCtx.views[i].label = label;
      return target;
    }
  }
  __rhinoLocalCtx.views.push({
    target: target, label: label, snap: __rhinoLocalCtx.sealed ? __rhinoLocalCtxSnapshot(target) : null,
  });
  return target;
}

function __rhinoLocalCtxSeal() {
  var i;
  for (i = 0; i < __rhinoLocalCtx.views.length; i += 1) {
    if (__rhinoLocalCtx.views[i].snap === null) {
      __rhinoLocalCtx.views[i].snap = __rhinoLocalCtxSnapshot(__rhinoLocalCtx.views[i].target);
    }
  }
  __rhinoLocalCtx.sealed = true;
}

// A measured mutation (token-context scopes.add()) moves the baseline.
function __rhinoLocalCtxRewatch(target) {
  var i;
  for (i = 0; i < __rhinoLocalCtx.views.length; i += 1) {
    if (__rhinoLocalCtx.views[i].target === target) {
      __rhinoLocalCtx.views[i].snap = __rhinoLocalCtxSnapshot(target);
    }
  }
}

// Compare one view with its snapshot; every difference is a recorded fault.
function __rhinoLocalCtxAuditView(view) {
  var i;
  var names;
  var own;
  var was;
  var seen;
  if (view.snap === null) {
    throw new Error("rhino-local: the context seed never sealed its views (__rhinoLocalCtxSeal)");
  }
  names = Object.getOwnPropertyNames(view.target);
  seen = {};
  for (i = 0; i < names.length; i += 1) {
    Object.defineProperty(seen, names[i], { value: true, enumerable: true, configurable: true });
    own = Object.getOwnPropertyDescriptor(view.target, names[i]);
    was = Object.prototype.hasOwnProperty.call(view.snap, names[i]) ? view.snap[names[i]] : null;
    if (was === null) {
      __rhinoLocalCtxUnmeasured(view.label + "." + names[i], "(adding a key to the Java object)");
    } else if ("value" in own ? !("value" in was) || own.value !== was.value : own.get !== was.get || own.set !== was.set) {
      __rhinoLocalCtxUnmeasured(view.label + "." + names[i], "(assigning or redefining a member of the Java object)");
    }
  }
  names = Object.keys(view.snap);
  for (i = 0; i < names.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(seen, names[i])) {
      __rhinoLocalCtxUnmeasured(view.label + "." + names[i], "(deleting a member of the Java object)");
    }
  }
}

// Before a measured mutation moves a view's baseline (__rhinoLocalCtxRewatch),
// audit what changed since the last snapshot, so an earlier unmeasured write
// (`scopes[0] = "x"`) is recorded rather than adopted into the new baseline
// (Sol ctx r3 P2-1).
function __rhinoLocalCtxCheck(target) {
  var i;
  for (i = 0; i < __rhinoLocalCtx.views.length; i += 1) {
    if (__rhinoLocalCtx.views[i].target === target && __rhinoLocalCtx.views[i].snap !== null) {
      __rhinoLocalCtxAuditView(__rhinoLocalCtx.views[i]);
    }
  }
}

function __rhinoLocalCtxAudit() {
  var v;
  for (v = 0; v < __rhinoLocalCtx.views.length; v += 1) {
    __rhinoLocalCtxAuditView(__rhinoLocalCtx.views[v]);
  }
}

// --- Value views -------------------------------------------------------------

function __rhinoLocalCtxBare() {
  return typeof Object.create === "function" ? Object.create(null) : {};
}

// A Java list: a real one (runtime.cjs, __rhinoLocalListView). It is not
// watched like the JS views: what a script does to it is the list's own
// behaviour, and the harvest reads the list as it then is.
function __rhinoLocalCtxList(items, immutable) {
  return __rhinoLocalListView(items, immutable);
}

// Member names every map view defines itself. A seeded key of one of these
// names cannot be an entry too, so it is refused rather than shadowed.
var __rhinoLocalCtxMapMethods = [
  "get", "size", "toString", "toJSON", "containsKey", "containsValue", "entrySet", "keySet", "values", "isEmpty",
  "put", "putAll", "remove", "clear", "forEach", "getOrDefault", "getClass", "hashCode", "equals",
  __rhinoLocalTagKey,
];

// A Java map as the context hands it over. Entries are enumerable accessors,
// so for...in and dot access see them; an entry whose value was not measured
// faults on read, and assigning one faults. get(k) answers like dot access,
// size() is measured, and String(v) only where `render` is given. `methods`
// overrides members of the faulting list, or `get`, with measured ones
// ({name: {arity, fn}}).
function __rhinoLocalCtxMap(label, keys, read, render, aliases, methods) {
  var map = {};
  var i;
  var define = function (key, enumerable, target) {
    // The caller's own measured methods are reserved too, so a seeded `keys`
    // cannot hide behind a context's keys() (Sol ctx r3 P2-3).
    if (__rhinoLocalCtxMapMethods.indexOf(key) !== -1 ||
      (methods && Object.prototype.hasOwnProperty.call(methods, key))) {
      throw __rhinoLocalCtxUnmeasured(label + "." + key,
        "as a seeded key (it shares its name with a Java Map method; the fixture cannot be represented)");
    }
    Object.defineProperty(map, key, {
      enumerable: enumerable,
      configurable: true,
      get: function () {
        return read(target);
      },
      set: function () {
        throw __rhinoLocalCtxUnmeasured(label + "." + key, "assignment");
      },
    });
  };
  for (i = 0; i < keys.length; i += 1) {
    define(keys[i], true, keys[i]);
  }
  var aliasKeys = aliases ? Object.keys(aliases) : [];
  for (i = 0; i < aliasKeys.length; i += 1) {
    if (keys.indexOf(aliasKeys[i]) === -1) {
      define(aliasKeys[i], false, aliases[aliasKeys[i]]);
    }
  }
  __rhinoLocalHide(map, "get", methods && methods.get ? null : function (key) {
    if (arguments.length !== 1) {
      throw __rhinoLocalCtxUnmeasured(label + ".get(" + __rhinoLocalArgShape(arguments) + ")");
    }
    var k = String(key);
    if (keys.indexOf(k) !== -1) {
      return read(k);
    }
    if (aliases && Object.prototype.hasOwnProperty.call(aliases, k)) {
      return read(aliases[k]);
    }
    throw __rhinoLocalCtxUnmeasured(label + ".get()", "of a key the map does not hold");
  });
  __rhinoLocalCtxMethod(map, label, "java.util.Map", "size", 0, function () {
    return keys.length;
  });
  __rhinoLocalHide(map, "toString", function () {
    if (render === null) {
      throw __rhinoLocalCtxUnmeasured("String(" + label + ")");
    }
    return render();
  });
  __rhinoLocalCtxFaulting(map, label, [
    "containsKey", "containsValue", "entrySet", "keySet", "values", "isEmpty", "put", "putAll", "remove", "clear",
    "forEach", "getOrDefault", "getClass", "hashCode", "equals",
  ].filter(function (name) {
    return !methods || !Object.prototype.hasOwnProperty.call(methods, name);
  }));
  if (methods) {
    Object.keys(methods).forEach(function (name) {
      __rhinoLocalCtxMethod(map, label, "java.util.Map", name, methods[name].arity, methods[name].fn);
    });
  }
  __rhinoLocalCtxToJSON(map, label);
  __rhinoLocalCtxTag(map, null, label);
  return __rhinoLocalCtxWatch(map, label);
}

// Header lookups are case-insensitive on AIC (measured: `["content-type"]` and
// `["Content-Type"]` both answer). A JS object cannot be, so each header is
// reachable by its seeded spelling, all lower case, and Title-Case.
function __rhinoLocalCtxHeaderAliases(names) {
  var aliases = {};
  var i;
  for (i = 0; i < names.length; i += 1) {
    Object.defineProperty(aliases, names[i].toLowerCase(), {
      value: names[i], enumerable: true, configurable: true, writable: true,
    });
    Object.defineProperty(aliases, names[i].toLowerCase().replace(/(^|-)([a-z])/g, function (m, dash, c) {
      return dash + c.toUpperCase();
    }), { value: names[i], enumerable: true, configurable: true, writable: true });
  }
  return aliases;
}

function __rhinoLocalCtxRenderMap(values) {
  var keys = Object.keys(values);
  var parts = [];
  var i;
  for (i = 0; i < keys.length; i += 1) {
    parts.push(JSON.stringify(keys[i]) + ": " + __rhinoLocalCtxRenderValue(values[keys[i]]));
  }
  return "{ " + parts.join(", ") + " }";
}

// Seeded values only: AIC holds them as Java strings, lists and Integers.
function __rhinoLocalCtxRenderValue(value) {
  if (Array.isArray(value)) {
    var parts = [];
    var i;
    for (i = 0; i < value.length; i += 1) {
      parts.push(__rhinoLocalCtxRenderValue(value[i]));
    }
    return "[ " + parts.join(", ") + " ]";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && value % 1 === 0) {
    return String(value);
  }
  throw __rhinoLocalCtxUnmeasured("String(map)", "holding a " + typeof value);
}

// --- Script values handed to a setter ----------------------------------------
//
// True only for the shapes JSON describes exactly: a string, finite number,
// boolean, a dense ordinary array, or an object whose prototype is
// Object.prototype (or null) and whose own properties are all enumerable data
// properties, recursively. A Date, RegExp, getter, view or Java object is
// none of these, and runtime.cjs's __rhinoLocalIsPlainObject (any non-array
// object) is too loose to tell. `nested` refuses null inside a value, which
// no capture measured.
function __rhinoLocalCtxPlainJson(value) {
  var proto;
  var names;
  var i;
  var own;
  if (__rhinoLocalListItems(value) !== null) {
    return false;
  }
  try {
    proto = Object.getPrototypeOf(value);
    names = Object.getOwnPropertyNames(value);
  } catch (e) {
    return false;
  }
  if (Array.isArray(value)) {
    if (proto !== Array.prototype) {
      return false;
    }
    for (i = 0; i < names.length; i += 1) {
      if (names[i] === "length") {
        continue;
      }
      if (String(Number(names[i]) >>> 0) !== names[i] || Number(names[i]) >= value.length) {
        return false;
      }
      own = Object.getOwnPropertyDescriptor(value, names[i]);
      if (!("value" in own) || !own.enumerable) {
        return false;
      }
    }
    return names.length === value.length + 1;
  }
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (i = 0; i < names.length; i += 1) {
    own = Object.getOwnPropertyDescriptor(value, names[i]);
    if (!("value" in own) || !own.enumerable) {
      return false;
    }
  }
  return true;
}

// `path` holds the objects on the active traversal path: meeting one again
// is a cycle, which faults rather than overflowing the stack into a catchable
// InternalError (Sol ctx r2 P2-1). The same object twice in an acyclic tree
// is not on the path the second time, and stays JSON.
function __rhinoLocalCtxJsonSafe(value, nested, path) {
  var i;
  var keys;
  var ok;
  if (value === null) {
    return !nested;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return isFinite(value);
  }
  if (typeof value !== "object" || !__rhinoLocalCtxPlainJson(value)) {
    return false;
  }
  path = path || [];
  if (path.indexOf(value) !== -1) {
    return false;
  }
  path.push(value);
  ok = true;
  keys = Object.keys(value);
  for (i = 0; ok && i < keys.length; i += 1) {
    ok = __rhinoLocalCtxJsonSafe(value[keys[i]], true, path);
  }
  path.pop();
  return ok;
}

// A script's own object, whatever its values are: Object.prototype (or no
// prototype) and enumerable data properties only.
function __rhinoLocalCtxIsPlainRecord(value) {
  var proto;
  if (value === null || typeof value !== "object" || Array.isArray(value) || __rhinoLocalListItems(value) !== null) {
    return false;
  }
  try {
    proto = Object.getPrototypeOf(value);
    return (proto === Object.prototype || proto === null) && Object.getOwnPropertyNames(value).every(function (name) {
      var own = Object.getOwnPropertyDescriptor(value, name);
      return "value" in own && own.enumerable;
    });
  } catch (e) {
    return false;
  }
}

// A JSON object (not array) by the same rule.
function __rhinoLocalCtxIsJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && __rhinoLocalCtxPlainJson(value);
}

// Copy a JSON-safe value into a fresh tree built with own data properties, so
// a `__proto__` key stays a key.
function __rhinoLocalCtxCopy(value) {
  var out;
  var keys;
  var i;
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    out = [];
    for (i = 0; i < value.length; i += 1) {
      out.push(__rhinoLocalCtxCopy(value[i]));
    }
    return out;
  }
  out = {};
  keys = Object.keys(value);
  for (i = 0; i < keys.length; i += 1) {
    Object.defineProperty(out, keys[i], {
      value: __rhinoLocalCtxCopy(value[keys[i]]), enumerable: true, configurable: true, writable: true,
    });
  }
  return out;
}

// --- Bindings several contexts share -------------------------------------------
//
// identity, scopes, requestProperties and clientProperties measured the same
// in the access-token and OIDC claims contexts (2026-11-10); where a member
// was measured in only one, the caller's `opts` says so.

// The directory's rules for what a user's store() writes, as the decision
// node's identity applies them (docs/api/14, "What store() writes"): all of it
// is checked before any is applied.
function __rhinoLocalCtxCheckStore(pending, names) {
  var codes = [];
  var add = function (code) {
    if (codes.indexOf(code) === -1) { codes.push(code); }
  };
  names.forEach(function (name) {
    if (/^userPassword$/i.test(name)) {
      throw __rhinoLocalCtxUnmeasured("identity.store()", "of " + name + ", which AM keeps and reads back as a hash,");
    }
    // IDM holds no cn, so the layouts leave it out; the directory requires one.
    var layout = __rhinoLocalIdentityLayout(name) ||
      (/^cn$/i.test(name) ? { none: "violation", one: "scalar", many: "unmeasured", syntax: null } : null);
    var given = pending[name];
    if (layout === null) {
      return;
    }
    var rule = given.length === 0 ? layout.none : given.length === 1 ? layout.one : layout.many;
    if (rule === "null error") {
      throw new InternalError("null");
    }
    if (rule === "unmeasured") {
      throw __rhinoLocalCtxUnmeasured("identity.store()", "of " + given.length + " values of " + JSON.stringify(name));
    }
    var refused = false;
    given.forEach(function (value) {
      var result = __rhinoLocalIdentityConvert(layout.syntax, value);
      if (result.unmeasured) {
        throw __rhinoLocalCtxUnmeasured("identity.store()", "of " + JSON.stringify(value) + " in " + JSON.stringify(name) + " (" + result.unmeasured + ")");
      }
      if (result.code !== undefined) {
        refused = true;
        add(result.code);
      }
    });
    // Malformed text in the custom attributes' JSON wins over its cardinality.
    if (rule === "violation" && !(layout.syntax === "bag" && refused)) {
      add(65);
    }
  });
  if (codes.length > 1) {
    throw __rhinoLocalCtxUnmeasured("identity.store()", "of values that break two directory rules at once (ldap errorcodes " + codes.join(" and ") + ")");
  }
  if (codes.length === 1) {
    throw __rhinoLocalIdentityUpdateError(codes[0]);
  }
}

// `opts.tag`: the measured Object.prototype.toString tag (`"JavaObject"` for
// may-act, 2026-11-10). Absent, the tag stays unmeasured and faults, as it
// did before that option existed. `opts.writes`: setAttribute and store are
// measured (access-token modification, 2026-11-14). setAttribute is not
// visible until store(); user store records one identityWrites entry per attribute.
// opts.kind distinguishes the measured agent refusal from user persistence.
// A list of none clears the attribute (docs/api/14), and `opts.adds`: so does
// addAttribute of an attribute with no value (OIDC claims, 2027-01-01).
function __rhinoLocalCtxBuildIdentity(seed, opts) {
  // store() throws for a name AM does not know, and these are IDM's names.
  // Which others a tenant's AM knows is not here, so the case says.
  var known = function (name) {
    return Object.prototype.hasOwnProperty.call(seed.attributes, name) ||
      Object.keys(__rhinoLocalIdentityPolicy.standard).indexOf(__rhinoLocalIdentityPolicy.canonicalName(name)) !== -1 ||
      __rhinoLocalIdentityPolicy.families.some(function (family) { return family[0].test(name); }) ||
      /^(cn|fr-idm-custom-attrs)$/i.test(name);
  };
  var amName = function (method, name) {
    if (typeof name !== "string") {
      throw __rhinoLocalCtxUnmeasured("identity." + method + "()", "with a " + typeof name + " attribute name");
    }
    if (name === "userName" || /^(custom_|fr(Unindexed|Indexed)(String|Multivalued|Integer|Date)[0-9]+$)/.test(name)) {
      throw __rhinoLocalCtxUnmeasured("identity." + method + "()",
        "of " + JSON.stringify(name) + ", an IDM property name; use the AM attribute's name (docs/api/14)");
    }
  };
  // Measured 2026-11-10: String(identity) is the wrapper's Java toString
  // (class@hash) while identity.toString() is "Cannot find function
  // toString", so the view has no toString at all and converts through
  // valueOf. A null prototype is what lets Rhino's own missing-member error
  // read as it does on AIC.
  var identity = Object.create(null);
  var attrs = seed.attributes;
  var writes = opts && opts.writes === true;
  var pending = {};
  var ngCls = "org.forgerock.openam.scripting.api.identity.ScriptedIdentityScriptWrapper";
  __rhinoLocalCtxMethod(identity, "identity", ngCls, "getName", 0, function () {
    return seed.name;
  });
  __rhinoLocalCtxMethod(identity, "identity", ngCls, "getUniversalId", 0, function () {
    return seed.universalId;
  });
  __rhinoLocalCtxMethod(identity, "identity", ngCls, "exists", 0, function () {
    return seed.exists;
  });
  __rhinoLocalCtxMethod(identity, "identity", ngCls, "getAttributeValues", 1, function (name) {
    var key = String(name);
    // An attribute the identity lacks reads as an empty list. Pending
    // setAttribute values are not visible until store().
    return __rhinoLocalCtxList(Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key].slice() : []);
  });
  if (writes) {
    __rhinoLocalCtxMethod(identity, "identity", ngCls, "setAttribute", 2, function (name, values) {
      var copy = [];
      var i;
      amName("setAttribute", name);
      if (!Array.isArray(values)) {
        throw __rhinoLocalCtxUnmeasured("identity.setAttribute()", "with a value that is not an array of strings");
      }
      for (i = 0; i < values.length; i += 1) {
        // Measured on this wrapper class in a journey (2026-12-27, docs/api/14).
        if (__rhinoLocalIsConcatenation(values[i])) {
          throw __rhinoLocalInternalError("org.mozilla.javascript.ConsString");
        }
        if (typeof values[i] !== "string") {
          throw __rhinoLocalCtxUnmeasured("identity.setAttribute()", "with a non-string value");
        }
        copy.push(values[i]);
      }
      Object.defineProperty(pending, name, {
        value: copy, enumerable: true, configurable: true, writable: true,
      });
      return undefined;
    });
    if (opts.adds) {
      __rhinoLocalCtxMethod(identity, "identity", ngCls, "addAttribute", 2, function (name, value) {
        amName("addAttribute", name);
        if (typeof value !== "string") {
          throw __rhinoLocalCtxUnmeasured("identity.addAttribute(" + __rhinoLocalArgShape(arguments) + ")");
        }
        if (Object.prototype.hasOwnProperty.call(pending, name) ||
          (Object.prototype.hasOwnProperty.call(attrs, name) && attrs[name].length > 0)) {
          throw __rhinoLocalCtxUnmeasured("identity.addAttribute()", "to an attribute that has a value or a write waiting");
        }
        Object.defineProperty(pending, name, {
          value: [String(value)], enumerable: true, configurable: true, writable: true,
        });
        return undefined;
      });
    }
    __rhinoLocalCtxMethod(identity, "identity", ngCls, "store", 0, function () {
      // Measured 2026-11-15: client_credentials resolves an agent identity.
      // AM accepts pending attributes but its Agents plugin refuses store().
      if (opts.kind === "agent") {
        throw __rhinoLocalJavaException(ngCls + "$IdentityUpdateException: " +
          "Exception persisting attribute: Plug-in com.sun.identity.idm.plugins.internal.AgentsRepo: " +
          "Error while setting attributes for agentonly=" + String(seed.name));
      }
      if (opts.kind !== "user") {
        throw __rhinoLocalCtxUnmeasured("identity.store()", "for an identity from this grant type");
      }
      var names = Object.keys(pending);
      var i;
      var stored;
      for (i = 0; i < names.length; i += 1) {
        if (!known(names[i])) {
          throw __rhinoLocalCtxUnmeasured("identity.store()", "of " + JSON.stringify(names[i]) +
            ": AM throws an IdentityUpdateException for an attribute it does not know; for one the tenant has, give it in given.identity.attributes, [] when it has no value");
        }
      }
      __rhinoLocalCtxCheckStore(pending, names);
      for (i = 0; i < names.length; i += 1) {
        stored = pending[names[i]].slice();
        Object.defineProperty(attrs, names[i], {
          value: stored, enumerable: true, configurable: true, writable: true,
        });
        __rhinoLocal.identityWrites.push({
          identity: String(seed.name),
          attribute: names[i],
          values: stored.slice(),
        });
        delete pending[names[i]];
      }
      return undefined;
    });
  }
  __rhinoLocalHide(identity, "valueOf", function () {
    return ngCls + "@rhino-local";
  });
  __rhinoLocalCtxFaulting(identity, "identity", (writes ? [] : ["setAttribute", "store"]).concat(
    writes && opts.adds ? [] : ["addAttribute"], ["getClass", "hashCode", "equals", "wait", "notify", "notifyAll"]));
  __rhinoLocalCtxToJSON(identity, "identity");
  // The tag is unmeasured except where the caller measured one (Sol ctx r2 P2-5).
  __rhinoLocalCtxTag(identity, opts && opts.tag ? opts.tag : null, "identity");
  return __rhinoLocalCtxWatch(identity, "identity");
}

// The `session` of a script an authorization-code exchange runs (measured
// 2026-12-27, docs/api/12). `read(name)` answers a string or null and
// `write(name, text)` keeps one: the journey emulator's are its live session's.
function __rhinoLocalCtxBuildSession(read, write) {
  var held = {};
  var label = "org.forgerock.openam.scripting.api.ScriptedSession";
  var unmeasured = function (what) {
    return __rhinoLocalCtxUnmeasured("session." + what);
  };
  var named = function (method, name) {
    if (typeof name === "string") {
      return name;
    }
    // A one-element list reads as its element's text.
    if (method === "getProperty" && Array.isArray(name) && name.length === 1 && typeof name[0] === "string") {
      return name[0];
    }
    throw unmeasured(method + "() with a name that is not a string");
  };
  // What for...in lists, in its order. Each is defined below.
  var listed = [
    "getClass", "wait", "getProperty", "hashCode", "setProperty", "equals", "notifyAll", "property", "toString",
    "class", "notify",
  ];
  var text = function () {
    return label + "@5e5510a1";
  };
  listed.forEach(function (name) {
    held[name] = undefined;
  });
  __rhinoLocalCtxMethod(held, "session", label, "getProperty", 1, function (name) {
    return read(named("getProperty", name));
  }, true);
  __rhinoLocalCtxMethod(held, "session", label, "setProperty", 2, function (name, value) {
    if (typeof value !== "string" && !(typeof value === "number" && isFinite(value) && value % 1 === 0)) {
      throw unmeasured("setProperty() with a value that is neither a string nor a whole number");
    }
    write(named("setProperty", name), String(value));
    return undefined;
  }, true);
  __rhinoLocalCtxTag(held, "JavaObject", "session");
  __rhinoLocalCtxFaulting(held, "session", ["getClass", "wait", "hashCode", "equals", "notifyAll", "notify"]);
  __rhinoLocalHide(held, "toString", text);
  Object.defineProperty(held, "class", {
    get: function () {
      throw unmeasured("class");
    },
  });
  listed.forEach(function (name) {
    Object.defineProperty(held, name, { enumerable: true });
  });
  __rhinoLocalHide(held, "toJSON", text);
  // The Java object has no Object prototype.
  __rhinoLocalHide(held, "hasOwnProperty", undefined);
  // Assigning to one or deleting one is a fault, found when the script ends.
  return __rhinoLocalCtxWatch(held, "session");
}

// A case's session: `properties` is the fixture, or undefined when the case
// gives none. `where` names the key that gives it, and `owned` lists the
// properties AM itself sets, whose values only the case can know.
function __rhinoLocalCtxSeedSession(properties, owned, where) {
  var held = __rhinoLocalClone(properties || {});
  __rhinoLocal.sessionProperties = held;
  __rhinoLocal.initialSessionProperties = __rhinoLocalClone(held);
  return __rhinoLocalCtxBuildSession(function (name) {
    if (Object.prototype.hasOwnProperty.call(held, name)) {
      return held[name];
    }
    if (properties === undefined || owned.indexOf(name) !== -1) {
      throw __rhinoLocalCtxUnmeasured("session.getProperty(" + JSON.stringify(name) + ")",
        properties === undefined
          ? "without a session fixture; give the session's properties in " + where
          : "of a property AM sets itself; give its value in " + where);
    }
    return null;
  }, function (name, value) {
    if (name !== "AuthLevel" && owned.indexOf(name) !== -1) {
      throw __rhinoLocalCtxUnmeasured("session.setProperty(" + JSON.stringify(name) + ", …)", "of a property AM owns");
    }
    Object.defineProperty(held, name, { value: value, enumerable: true, configurable: true, writable: true });
  });
}

// The session's properties as the case asserts them. __rhinoLocalHarvest
// drops them for a script that assigns `outcome`, which means nothing here.
function __rhinoLocalCtxHarvestSession(effects) {
  effects.sessionProperties = {
    initial: __rhinoLocal.initialSessionProperties,
    final: __rhinoLocalClone(__rhinoLocal.sessionProperties),
  };
}

// The scopes binding: a real Java list of the scope strings.
function __rhinoLocalCtxBuildScopes(items) {
  return __rhinoLocalCtxList(items.slice());
}

// `opts.paramsGetMissing`: requestParams.get() of an absent key is null
// (measured for OIDC claims); otherwise it faults. `opts.javaTags`: the value
// lists' tag is `[object JavaList]` (measured for validate scope).
function __rhinoLocalCtxBuildRequest(seed, realm, opts) {
  var listOf = function (values) {
    return __rhinoLocalCtxList(values.slice());
  };
  var listMap = function (label, values, aliases, methods) {
    var lists = __rhinoLocalCtxBare();
    Object.keys(values).forEach(function (k) {
      lists[k] = listOf(values[k]);
    });
    return __rhinoLocalCtxMap(label, Object.keys(values), function (k) {
      return lists[k];
    }, function () {
      return __rhinoLocalCtxRenderMap(values);
    }, aliases, methods);
  };
  var params = listMap("requestProperties.requestParams", seed.params, null, opts && opts.paramsGetMissing
    ? {
      // Measured for OIDC claims (2026-11-10): get() of an absent parameter
      // is null, as Java's Map.get is.
      get: {
        arity: 1,
        fn: function (key) {
          var k = String(key);
          return Object.prototype.hasOwnProperty.call(seed.params, k) ? params[k] : null;
        },
      },
    }
    : null);
  var headers = listMap("requestProperties.requestHeaders", seed.headers,
    __rhinoLocalCtxHeaderAliases(Object.keys(seed.headers)));
  var values = {
    realm: realm,
    requestHeaders: headers,
    requestParams: params,
    requestUri: seed.uri,
  };
  return __rhinoLocalCtxMap("requestProperties", ["realm", "requestHeaders", "requestParams", "requestUri"],
    function (k) {
      return values[k];
    }, null);
}

// `opts.redirectUris`: next-gen redirectUris reads as a list (measured for
// OIDC claims and validate scope); otherwise it is unmeasured.
// `opts.javaTags`: customProperties is `[object JavaMap]` (measured for
// validate scope).
function __rhinoLocalCtxBuildClient(seed, opts) {
  var custom = __rhinoLocalCtxMap("clientProperties.customProperties", Object.keys(seed.customProperties),
    function () {
      throw __rhinoLocalCtxUnmeasured("clientProperties.customProperties", "entry values");
    }, Object.keys(seed.customProperties).length === 0 ? function () {
      return "{  }";
    } : null);
  if (opts && opts.javaTags) {
    __rhinoLocalCtxTag(custom, "JavaMap", "clientProperties.customProperties");
  }
  var setClasses = {
    allowedGrantTypes: "java.util.HashSet",
    allowedScopes: "java.util.TreeSet",
    allowedResponseTypes: "java.util.LinkedHashSet",
  };
  var keys = ["allowedGrantTypes", "clientId", "customProperties", "redirectUris", "allowedScopes", "allowedResponseTypes"];
  return __rhinoLocalCtxMap("clientProperties", keys, function (k) {
    if (k === "clientId") {
      return seed.clientId;
    }
    if (k === "customProperties") {
      return custom;
    }
    if (k === "redirectUris") {
      if (!opts || !opts.redirectUris) {
        throw __rhinoLocalCtxUnmeasured("clientProperties.redirectUris");
      }
      return __rhinoLocalCtxList(seed.redirectUris.slice());
    }
    // Measured: the raw Java set is handed over, which the context's class
    // shutter refuses.
    throw __rhinoLocalShutterError(setClasses[k]);
  }, null);
}


// Reset per run, from a context seed.
function __rhinoLocalCtxBegin() {
  __rhinoLocalCtx.views = [];
  __rhinoLocalCtx.sealed = false;
}

function __rhinoLocalCtxUnbind(names) {
  var i;
  for (i = 0; i < names.length; i += 1) {
    delete __rhinoLocalTop[names[i]];
  }
}
