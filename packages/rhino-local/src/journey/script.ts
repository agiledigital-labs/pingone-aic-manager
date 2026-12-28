/** Journey-specific overlay over the existing AM binding runtime. Host work uses the runner bridge. */
import { readFileSync } from "node:fs";
import { casePreamble, type CasePreamble } from "../bindings/preamble.ts";
import { bindingsJsonPath } from "../paths.ts";
import type { Given, CallbackEffect } from "../case/types.ts";
import type { Document } from "../idm/types.ts";
import type { JourneyConfig } from "./config.ts";
import type { ScriptDocument } from "./types.ts";

export type ScriptState = {
  shared: Document;
  transient: Document;
  callbacks: CallbackEffect[];
  tree: string;
  inner: boolean;
  /** The executing tree's own `mustRun`, which `journey.mustRun()` answers. */
  mustRun: boolean;
  identityResource: string;
  realm: string;
  scriptName: string;
  scriptId: string;
  existingSession?: Record<string, string>;
  /** The session cookie the request carried. */
  sessionCookie?: { name: string; value: string };
  /** The tenant's session cookie name, the script's `cookieName` binding. */
  cookieName?: string;
  /** Properties earlier nodes of this journey put on the session being built. */
  priorSessionProperties?: Record<string, string>;
  headers?: Record<string, string[]>;
  cookies?: Record<string, string>;
  parameters?: Record<string, string[]>;
  /** Buckets whose objectAttributes AM hands a script as a Java map rather than a JS object. */
  javaMaps?: { shared: boolean; transient: boolean };
  /** LIBRARY script sources by name: what `require(name)` loads, as on the tenant. */
  libraries?: Record<string, string>;
  /** LIBRARY scripts that cannot be run here, by name: why requiring one is a fault. */
  unusableLibraries?: Record<string, string>;
  /** The environment's ESVs, as `systemEnv.getProperty` reads them. */
  esv?: Record<string, string | null>;
  esvUndeclared?: "error" | "absent";
  /**
   * A custom (node designer) node's script: it sees only the bindings doc 25 measured there
   * (`properties`, `nodeState.get` / `putShared`, `systemEnv.getProperty` and the assigned
   * `outcome`); reaching any other
   * one is missing behaviour naming it.
   */
  customNode?: boolean;
  /**
   * A Configuration Provider node's script, which has its own context: `resumed` when the request
   * answers the wrapped node's callbacks.
   */
  configProvider?: { resumed: boolean };
  /** A script an OAuth2 exchange runs: its context, the seed of its bindings, its user's `_id`, and whether AM binds `session`. */
  oauth?: { context: "OIDC_CLAIMS" | "OAUTH2_ACCESS_TOKEN_MODIFICATION" | "OAUTH2_MAY_ACT"; given: Document; user: string; session: boolean };
};

/*
 * Runs once, before author code, while the runner's bridge global exists. Every
 * function it installs comes from the bridge (Java), so author code cannot reach
 * this closure: no installed function's __parent__ leads back here, and the
 * bridge holds the harvest, the error message and the host transport in Java
 * fields. See java/AmHostBridge.java for what that does and does not cover.
 */
/** utils members docs/api/12 measured; any other utils member is refused. */
const MEASURED_UTILS = [
  ...["base64", "base64url"].flatMap((codec) =>
    ["encode", "decode", "decodeToBytes", "btoa", "atob"].map((name) => `${codec}.${name}`),
  ),
  "types.stringToBytes",
  "types.bytesToString",
  "crypto.randomUUID",
  "crypto.getRandomValues",
  "crypto.checkBcrypt",
  ...["encrypt", "decrypt", "generateKey", "digest", "sign", "verify", "deriveKey"].map(
    (name) => `crypto.subtle.${name}`,
  ),
];
/**
 * The names a custom node's script must not reach: every next-gen decision binding but the
 * `CUSTOM_VIEWS` ones, read from the binding list itself, plus the globals the harness adds beside
 * them.
 */
let blockedCache: string[] | undefined;
export function customBlocked(): string[] {
  if (blockedCache) return blockedCache;
  const list = JSON.parse(readFileSync(bindingsJsonPath, "utf8")) as {
    bindings: { name: string }[];
  };
  const names = new Set(list.bindings.map((binding) => binding.name));
  for (const name of ["existingSession", "require", "sharedState", "transientState"])
    names.add(name);
  for (const name of Object.keys(CUSTOM_VIEWS)) names.delete(name);
  blockedCache = [...names].sort();
  return blockedCache;
}
/**
 * The bindings a custom node reaches beyond `properties` and `outcome`, and the methods each
 * offers: `nodeState` `get` and `putShared` (doc 25, custom node types), and `systemEnv`
 * `getProperty`, which `scripts/experiment-journey-esv-placeholders.sh` calls in a custom node
 * (doc 25, ESV placeholders in custom node properties). Nothing else of either was measured there.
 */
/**
 * Each allowed method maps to the number of arguments the view forwards, or `null` for all of them.
 * `get(key)` and `putShared(key, value)` forward exactly those, as the view always has, so a call
 * with extra arguments (`['realm'].map(nodeState.get)` passes value, index and array) behaves as
 * before rather than meeting the binding's arity check. `getProperty` forwards what it is given, as
 * the binding does in a Scripted Decision node; only its one-argument call is measured here, and
 * its overloads in a custom node are assumed parity with doc 12, and its arity error is the local
 * Scripted Decision binding's, whose arity basis runtime.cjs marks assumed (doc 25 says so).
 */
const CUSTOM_VIEWS: Readonly<Record<string, Readonly<Record<string, number | null>>>> = {
  nodeState: { get: 1, putShared: 2 },
  systemEnv: { getProperty: null },
};
/**
 * A custom node's restricted views of those bindings, built in the decision scope where the bridge
 * is reachable and handed to the custom node's own scope (java/CustomNodeScope.java). Every other
 * method the binding has is a refusal naming it (`custom node binding: nodeState.<method>`); the
 * emulated `systemEnv` has no other method, so there an unknown member is simply undefined. The
 * legacy `nodeState.getShared` and `getTransient` are not among them -- the decision overlay deletes
 * them first, as doc 25 measured -- so calling one is an ordinary TypeError, a throw like any other.
 */
const customNodeViews = `
(function (host, views) {
  var global = this, out = {};
  Object.keys(views).forEach(function (name) {
    var target = global[name], arity = views[name], view = {};
    Object.keys(target).forEach(function (key) {
      if (typeof target[key] === 'function' && !Object.prototype.hasOwnProperty.call(arity, key))
        view[key] = host('refusal', 'custom node binding: ' + name + '.' + key);
    });
    Object.keys(arity).forEach(function (key) {
      view[key] = function () {
        // Fixed direct calls, as the view had before: nothing here reaches a prototype method the
        // script can replace, so a plain read does not depend on the script's Array.prototype.
        // getProperty's own arities (1..3) go direct too; only a longer call, which the binding
        // refuses by arity, goes through apply.
        var n = arity[key] === null ? arguments.length : arity[key], a = arguments;
        var result = n === 0 ? target[key]()
          : n === 1 ? target[key](a[0])
          : n === 2 ? target[key](a[0], a[1])
          : n === 3 ? target[key](a[0], a[1], a[2])
          : target[key].apply(target, a);
        return result === target ? view : result;
      };
    });
    out[name] = view;
  });
  __rhinoLocalCustomViews = out;
})(__rhinoLocalJourneyHost, ${JSON.stringify(CUSTOM_VIEWS)});
`;
const overlay = (maps: { shared: boolean; transient: boolean }) => `
(function (host, measuredUtils, maps) {
  host('install', __rhinoLocal, action);
  // Script logger lines go to the bridge, which holds them in Java: they survive a
  // throw, which no harvest does, and the author cannot rebind them.
  __rhinoLocal.logs = { push: host('log') };
  // Every rhino-local diagnostic goes through this global; in a journey it is
  // missing behaviour, decided in Java by which function ran, not by error text.
  __rhinoLocalFail = host('unsupported');
  ['shared', 'transient'].forEach(function (bucket) {
    var value = __rhinoLocal[bucket].objectAttributes;
    if (maps[bucket] && value !== null && typeof value === 'object' && !Array.isArray(value))
      __rhinoLocal[bucket].objectAttributes = __rhinoLocalAsJavaMap(value);
  });

  // Every generated stub calls this global.
  __rhinoLocalNotMocked = host('notMocked');

  function refuse(object, prefix, allowed) {
    Object.keys(object).forEach(function (key) {
      if (typeof object[key] === 'function' && allowed.indexOf(key) === -1) {
        object[key] = host('refusal', prefix + '.' + key);
      }
    });
  }
  refuse(action, 'action', ['goTo', 'withErrorMessage', 'withLockoutMessage', 'putSessionProperty',
    'removeSessionProperty', 'withHeader', 'withStage', 'withDescription', 'toString']);
  action.withErrorMessage = host('errorMessage');
  action.withHeader = host('responseText', 'withHeader', 'header');
  action.withStage = host('responseText', 'withStage', 'stage');
  action.withDescription = host('responseText', 'withDescription', 'description');
  action.withLockoutMessage = host('chain');
  // The measured next-gen factory does not expose the legacy bucket getters.
  delete nodeState.getShared;
  delete nodeState.getTransient;
  refuse(nodeState, 'nodeState', ['get', 'getObject', 'putShared', 'putTransient',
    'mergeShared', 'mergeTransient', 'isDefined', 'remove', 'keys']);
  var hostMethods = ['read', 'create', 'update', 'patch', 'delete', 'query', 'action'];
  hostMethods.forEach(function (method) {
    openidm[method] = host('method', method);
  });
  refuse(openidm, 'openidm', hostMethods);
  httpClient.send = host('http');
  // utils is nested: walk every own member, enumerable or not. Measured members
  // run locally and record provenance; anything else is refused.
  (function observe(object, prefix, depth) {
    if (depth > 4) return;
    Object.getOwnPropertyNames(object).forEach(function (key) {
      var value = object[key], path = prefix + key;
      if (typeof value === 'function') {
        object[key] = measuredUtils.indexOf(path) !== -1
          ? host('observe', value, 'utils.' + path)
          : host('refusal', 'utils.' + path);
      } else if (value !== null && typeof value === 'object') {
        observe(value, path + '.', depth + 1);
      }
    });
  })(utils, '', 0);
  // The user records are the IDM emulator's: each identity call reads or writes them there.
  __rhinoLocal.identityHost = host('method', 'identity');
  __rhinoLocal.identityHost.collection = 'managed/' + realm.split('/').pop() + '_user';
  // What AM answers with although IDM's record holds nothing for it.
  __rhinoLocal.identityHost.unread = ['dn', 'objectclass', 'userpassword', 'cn'];
  refuse(idRepository, 'idRepository', ['getIdentity', 'createUser']);
  refuse(secrets, 'secrets', []);
  refuse(cacheManager, 'cacheManager', []);
})(__rhinoLocalJourneyHost, ${JSON.stringify(MEASURED_UTILS)}, ${JSON.stringify(maps)});
`;

/**
 * The bindings of a script an OAuth2 exchange runs. `identity` is the user's own record, live, as
 * `idRepository.getIdentity` gives it, and `session` reads and writes the journey's session: both are
 * set after the context's seed, which binds a fixture identity and no session (docs/api/12, "OIDC claims").
 */
const OAUTH_SEED = {
  OIDC_CLAIMS: "__rhinoLocalSeedOidcClaims",
  OAUTH2_ACCESS_TOKEN_MODIFICATION: "__rhinoLocalSeedAccessToken",
  OAUTH2_MAY_ACT: "__rhinoLocalSeedMayAct",
} as const;
const oauthBindings = ({ context, given, user, session }: NonNullable<ScriptState["oauth"]>): string => `
(function (host) {
  var user = idRepository.getIdentity(${JSON.stringify(user)});
  ${OAUTH_SEED[context]}(${JSON.stringify(given)});
  identity = user;
  if (!${session}) return;
  var held = {}, label = 'org.forgerock.openam.scripting.api.ScriptedSession', call = host('method', 'session');
  var unmeasured = function (what) { return __rhinoLocalCtxUnmeasured('session.' + what); };
  var named = function (method, name) {
    if (typeof name === 'string') return name;
    // A one-element list reads as its element's text.
    if (method === 'getProperty' && Array.isArray(name) && name.length === 1 && typeof name[0] === 'string') return name[0];
    throw unmeasured(method + '() with a name that is not a string');
  };
  // What for...in lists, in its order (measured 2026-12-27). Each is defined below.
  var listed = ['getClass', 'wait', 'getProperty', 'hashCode', 'setProperty', 'equals', 'notifyAll', 'property', 'toString', 'class', 'notify'];
  listed.forEach(function (name) { held[name] = undefined; });
  var text = function () { return label + '@5e5510a1'; };
  __rhinoLocalCtxMethod(held, 'session', label, 'getProperty', 1, function (name) {
    return call('get', named('getProperty', name));
  }, true);
  __rhinoLocalCtxMethod(held, 'session', label, 'setProperty', 2, function (name, value) {
    if (typeof value !== 'string' && !(typeof value === 'number' && isFinite(value) && value % 1 === 0))
      throw unmeasured('setProperty() with a value that is neither a string nor a whole number');
    call('set', named('setProperty', name), String(value));
    return undefined;
  }, true);
  __rhinoLocalCtxTag(held, 'JavaObject', 'session');
  __rhinoLocalCtxFaulting(held, 'session', ['getClass', 'wait', 'hashCode', 'equals', 'notifyAll', 'notify']);
  __rhinoLocalHide(held, 'toString', text);
  Object.defineProperty(held, 'class', { get: function () { throw unmeasured('class'); } });
  listed.forEach(function (name) { Object.defineProperty(held, name, { enumerable: true }); });
  __rhinoLocalHide(held, 'toJSON', text);
  // The Java object has no Object prototype (measured 2026-12-27).
  __rhinoLocalHide(held, 'hasOwnProperty', undefined);
  // Assigning to one or deleting one is a fault, found when the script ends.
  session = __rhinoLocalCtxWatch(held, 'session');
})(__rhinoLocalJourneyHost);
`;

/** The case preamble plus the journey overlay; only the overlay is new per step. */
export function journeyPreamble(state: ScriptState): CasePreamble {
  const cookies = { ...state.cookies };
  // The runtime adds the session's cookie itself.
  if (state.existingSession && state.sessionCookie) delete cookies[state.sessionCookie.name];
  const given: Given & { sessionCookie?: string; unusableLibraries?: Record<string, string> } = {
    engine: "next-gen",
    sharedState: state.shared,
    transientState: state.transient,
    callbacks: state.callbacks,
    realm: state.realm, // `/alpha`, measured 2026-12-27
    scriptName: state.scriptName,
    loggerScriptId: state.scriptId,
    requestHeaders: state.headers ?? {},
    requestCookies: cookies,
    requestParameters: state.parameters ?? {},
    esv: state.esv ?? {},
    esvUndeclared: state.esvUndeclared ?? "error",
    ...(state.libraries && Object.keys(state.libraries).length
      ? { libraries: state.libraries }
      : {}),
    ...(state.unusableLibraries ? { unusableLibraries: state.unusableLibraries } : {}),
    ...(state.cookieName === undefined ? {} : { cookieName: state.cookieName }),
    ...(state.existingSession ? { existingSession: state.existingSession } : {}),
    ...(state.existingSession && state.sessionCookie
      ? { sessionCookie: state.sessionCookie.value }
      : {}),
    ...(state.priorSessionProperties ? { priorSessionProperties: state.priorSessionProperties } : {}),
    bindings: {
      journey: {
        name: state.tree,
        innerJourney: state.inner,
        identityResource: state.identityResource,
        mustRun: state.mustRun,
      },
    },
  };
  const base = casePreamble(given);
  const provider = state.configProvider;
  const context = provider ? "CONFIG_PROVIDER_NODE" : state.oauth?.context;
  return {
    ...base,
    ...(context ? { prelude: casePreamble({}, { context }).prelude } : {}),
    preamble:
      base.preamble +
      overlay(state.javaMaps ?? { shared: false, transient: false }) +
      (state.customNode ? customNodeViews : "") +
      // After the overlay, so the context's own views are the ones the script meets.
      (provider
        ? `\n__rhinoLocalSeedConfigProvider(${JSON.stringify({
            requestHeaders: state.headers ?? {},
            requestParameters: state.parameters ?? {},
            resumed: provider.resumed,
          })});\n`
        : "") +
      (state.oauth ? oauthBindings(state.oauth) : ""),
  };
}
/** Why a LIBRARY script cannot be run here, as a decision script's checks say it. */
function unusableLibrary(script: ScriptDocument): string | undefined {
  if (script.language && script.language !== "JAVASCRIPT") return `script language: ${script.language}`;
  return script.evaluatorVersion === "2.0" ? undefined : `script evaluatorVersion: ${script.evaluatorVersion}`;
}
/** The config's LIBRARY scripts keyed by script name: the decoded body, or why requiring it is a fault. One with no name cannot be required. */
export function libraryBodies(config: JourneyConfig): { libraries: Record<string, string>; unusable: Record<string, string> } {
  const libraries: Record<string, string> = Object.create(null) as Record<string, string>;
  const unusable: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const script of Object.values(config.scripts)) {
    if (script.context !== "LIBRARY" || typeof script.name !== "string") continue;
    if (typeof script.script !== "string") continue;
    const why = unusableLibrary(script);
    if (why === undefined) libraries[script.name] = Buffer.from(script.script, "base64").toString("utf8");
    else unusable[script.name] = why;
  }
  return { libraries, unusable };
}
