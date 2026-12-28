/** Framework-free authenticate state machine. AM executes scripts; the supplied IDM instance owns storage. */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { CallbackEffect } from "../case/types.ts";
import {
  EmulationFailure,
  EmulationFailureJournal,
  emulationFailure,
  responseFailure,
} from "../emulation.ts";
import type { IdmEmulator } from "../idm/emulator.ts";
import { isDocument, setOwn } from "../idm/document.ts";
import { Evidence } from "../idm/provenance.ts";
import type { Document, Provenance } from "../idm/types.ts";
import type { HostCall, JsonValue } from "../protocol.ts";
import { HostCallError, type RhinoRunner } from "../runner.ts";
import type { DeviceProfile, DeviceProfiles } from "./device-nodes.ts";
import { accessTokenClassAllowList, configProviderClassAllowList, decisionNodeClassAllowList, mayActClassAllowList, oidcClaimsClassAllowList } from "../bindings/allowlist.ts";
import { SUCCESS_NODE_ID, FAILURE_NODE_ID } from "../aic/constants.ts";
import { USERNAME_CALLBACKS, fromWire, toWire, type WireCallback } from "./callbacks.ts";
import { JourneyNodes, EMULATED, type NodeResult } from "./nodes.ts";
import { JourneyConfig } from "./config.ts";
import { decodeJwt, liveSession, OAuth, OAUTH_SOURCE, PINNED_SOURCE, sessionEnded, type LiveSession, type OAuthScript } from "./oauth.ts";
import { customBlocked, journeyPreamble } from "./script.ts";
import { SYSTEM_SESSION_PROPERTIES, localizedText } from "./shared.ts";
import { DEFAULT_ORIGIN, JourneyLogs, SCRIPT_LOG_LEVELS, type JourneyLogOptions, type RequestLog } from "./emit.ts";
import {
  EXTRA_OUTCOMES,
  STANDABLE,
  STUB_TYPES,
  ESV_PLACEHOLDER,
  SCRIPT_ERROR_OUTCOME,
  customNodeProperties,
  customOutcomes,
  type CustomNodeType,
  extraOutcomes,
} from "./extra-nodes.ts";
import { declaredOutcomes, esvByFullName, type DeclaredOutcome, type DeclaredOutcomes } from "./options.ts";
import type {
  AuthenticateRequest,
  AuthenticateResult,
  HttpMock,
  NodeDocument,
  OAuthRequest,
  ScriptDocument,
  PasswordPolicy,
  AttributePolicy,
  SessionDelta,
  TermsAndConditions,
  TreeDocument,
} from "./types.ts";
const SOURCE = "docs/api/25-journey-runtime.md (measurement agent, 2026-11-02)";
/** How each context's script runs: what reads its result, and the classes it may name. */
const OAUTH_RUN = {
  OIDC_CLAIMS: { configHarvest: "__rhinoLocalJourneyOidcToken", allowed: oidcClaimsClassAllowList },
  OAUTH2_ACCESS_TOKEN_MODIFICATION: { configHarvest: "__rhinoLocalJourneyAccessToken", allowed: accessTokenClassAllowList },
  OAUTH2_MAY_ACT: { configHarvest: "__rhinoLocalJourneyMayAct", allowed: mayActClassAllowList },
} as const;
const RESPONSE_SOURCE =
  "docs/api/25-journey-runtime.md (Global outcome and response text; Failure URL; Redirect callback; Existing session and mustRun, 2026-12-24)";
const IDENTITY_SOURCE = "docs/api/14-am-identity-attributes.md (idRepository in a journey, 2026-12-27)";
const HTTP_BODY_SOURCE =
  "docs/api/12-script-bindings-matrix.md (httpClient.send body serialization; §4 string escaping, 2026-11-04)";
type Frame = {
  tree: string;
  node: string;
  transient: Document;
  /** transient.objectAttributes is a Java map in AM, not a JS object. */
  javaMap?: boolean;
};
/** Doc 25 probes: objectAttributes a node writes prints in Java-map form in the next script. */
function wroteObjectAttributes(state: State, frame: Frame, before: readonly unknown[]): void {
  if (JSON.stringify(state.shared.objectAttributes) !== JSON.stringify(before[0]))
    state.javaMap = isDocument(state.shared.objectAttributes);
  if (JSON.stringify(frame.transient.objectAttributes) !== JSON.stringify(before[1]))
    frame.javaMap = isDocument(frame.transient.objectAttributes);
}
type State = {
  shared: Document;
  /** shared.objectAttributes is a Java map in AM, not a JS object. */
  javaMap?: boolean;
  frames: Frame[];
  errorMessage: string | null;
  pending?: WireCallback[];
  /** Callbacks each Page child sent at discovery, and the callbacks themselves. */
  page?: { counts: number[]; effects: CallbackEffect[] };
  /** The session whose cookie the current request carries; each request decides it afresh. */
  existingSession?: Record<string, string>;
  /** The session shared `username` was filled from, which a later request need not carry. */
  sessionUser?: Record<string, string>;
  /** The first request carried a session and ForceAuth=true, which its answers need not repeat. */
  forced?: boolean;
  /** What nodes have asked of the session the journey creates on success. */
  session?: SessionDelta;
  /** Evidence gathered before a round trip; the eventual result depends on it too. */
  provenance?: Provenance[];
  /** The `_id` the next callback sent in this journey carries (doc 25, callback `_id`). */
  nextCallbackId?: number;
  /** How often this journey has taken a declared outcome of each node. */
  declaredVisits?: Record<string, number>;
  /** The transaction this journey is done for, when an advice asked for it. */
  transaction?: string;
  /** The journey's log identity (`trackingIds[0]`), kept across every round trip of it. */
  tracking?: string;
};
export type JourneyOptions = {
  /**
   * What a node did, by node id, for otherwise unimplemented node types only: its outcome, or with
   * the shared and transient state it left (`{ outcome, shared, transient }`). A list gives one of
   * these for each time a journey reaches the node, in order; a visit past its end is a fault.
   */
  declaredOutcomes?: Readonly<Record<string, DeclaredOutcomes>>;
  http?: HttpMock;
  /** Complete existing-session snapshots supplied by cookie value; not fabricated from tokenId. */
  sessions?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  cookieName?: string;
  /** The realm's Terms and Conditions, which Accept Terms and Conditions presents. */
  termsAndConditions?: TermsAndConditions;
  /** The realm password policy Validated Password evaluates when `validateInput` is true. */
  passwordPolicy?: PasswordPolicy;
  /** IDM policy per attribute name, which Attribute Collector evaluates when `validateInputs` is true. */
  attributePolicies?: Readonly<Record<string, AttributePolicy>>;
  /** The device profiles AM already holds, by user `_id`; `JourneyEmulator.deviceProfiles` reads them back. */
  deviceProfiles?: Readonly<Record<string, readonly DeviceProfile[]>>;
  maxTransitions?: number;
  timeoutMs?: number;
  /**
   * The `_id` source for managed objects this engine's journeys create without naming one
   * (`IdmEmulator.withIds`); default: the IDM emulator's own.
   */
  idmIds?: () => string;
  /**
   * Where the AIC log records of each authenticate request go. Without a sink nothing is
   * emitted and nothing else changes. `origin` and `latencyMs` are the knobs of
   * src/journey/emit.ts; `origin` is also the host a persistent cookie's `Domain` names when the
   * request carries no `url`, sink or not.
   */
  logSink?: JourneyLogOptions["sink"];
  /**
   * The one clock, in epoch nanoseconds, injected so a virtual clock can drive it: log records
   * are stamped with it and nodes that stamp time (OTP, Terms and Conditions) read it. Defaults
   * to real time.
   */
  now?: JourneyLogOptions["now"];
  origin?: JourneyLogOptions["origin"];
  latencyMs?: JourneyLogOptions["latencyMs"];
  /**
   * A fault injector, for traffic drivers: asked as a node completes, and when it says yes the
   * node's record carries outcome "false" and the journey ends there FAILED (401), whatever the
   * node decided and however the tree wires "false". Not an AM behaviour; absent, nothing changes.
   */
  failAt?: (node: { tree: string; nodeId: string }) => boolean;
  /**
   * The environment's ESVs, by full name (`esv.some.name`) or, as in `defineSuite`, by what follows
   * `esv.`. `systemEnv.getProperty` reads them, and so do `&{esv.…}` placeholders in the node
   * configuration the emulator reads. `null` says the environment lacks that one, which a script
   * reads as `null`. A name that is not here is a fault: see `esvUndeclared`.
   */
  esv?: Readonly<Record<string, string | null>>;
  /**
   * What `systemEnv.getProperty` does with an ESV that `esv` does not name: `"error"` (the default)
   * fails the test, `"absent"` reads it as AIC reads one the environment lacks.
   */
  esvUndeclared?: "error" | "absent";
  /** The secret of each confidential OAuth2 client a test exchanges a code with, by client id: made up, since an export has none. */
  oauthSecrets?: Readonly<Record<string, string>>;
};
/** What `exchangeSession` got: the reply of the endpoint that answered last, and the claims of the tokens in it. */
export type SessionExchange = {
  status: number;
  body: JsonValue;
  idToken?: Document;
  accessToken?: Document;
  provenance: readonly Provenance[];
};
const OUTCOMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  UsernameCollectorNode: ["outcome"],
  PasswordCollectorNode: ["outcome"],
  AttributeCollectorNode: ["outcome"],
  ValidatedUsernameNode: ["outcome"],
  ValidatedPasswordNode: ["outcome"],
  IdentifyExistingUserNode: ["true", "false"],
  CreateObjectNode: ["CREATED", "FAILURE"],
  PatchObjectNode: ["PATCHED", "FAILURE"],
  ...EXTRA_OUTCOMES,
});
const PAGE_CHILDREN: readonly string[] = [
  "ScriptedDecisionNode",
  "UsernameCollectorNode",
  "PasswordCollectorNode",
  "AttributeCollectorNode",
  "ValidatedPasswordNode",
  "AcceptTermsAndConditionsNode",
  "product-CaptchaNode",
  "ValidatedUsernameNode",
  "MessageNode",
  "GetAuthenticatorAppNode",
  "OneTimePasswordCollectorDecisionNode",
  "ChoiceCollectorNode",
  "DeviceProfileCollectorNode",
];
/**
 * A node's stored outcome vocabulary, as doc 25's listOutcomes table reports it;
 * undefined for a type the table does not cover.
 */
export function listOutcomes(
  config: JourneyConfig,
  type: string,
  node: NodeDocument,
  missing: (name: string) => never,
): readonly string[] | undefined {
  if (type === "ScriptedDecisionNode") {
    if (node.outcomes === undefined) return [];
    if (!Array.isArray(node.outcomes) || node.outcomes.some((name) => typeof name !== "string"))
      missing("ScriptedDecisionNode outcomes configuration");
    return node.outcomes;
  }
  if (type === "InnerTreeEvaluatorNode")
    return node.displayErrorOutcome ? ["true", "false", "error"] : ["true", "false"];
  if (type === "PageNode") {
    if (!Array.isArray(node.nodes) || node.nodes.length === 0) return [];
    const last = node.nodes.at(-1);
    if (!isDocument(last) || typeof last._id !== "string" || typeof last.nodeType !== "string")
      missing("PageNode declared outcome child reference");
    if (last.nodeType === "PageNode") missing("nested PageNode outcome declaration");
    const child = config.node(last.nodeType, last._id);
    if (!child) missing(`PageNode declared outcome child configuration: ${last._id}`);
    return listOutcomes(config, last.nodeType, child, missing);
  }
  if (type.startsWith("designer-")) {
    const def = config.customNodeTypes[type];
    if (!def) missing(`custom node type: ${type}`);
    return customOutcomes(def);
  }
  if (type === "ConfigProviderNode") {
    if (typeof node.nodeType !== "string") return undefined;
    // AM lists the wrapped type's outcomes for a configuration that does not exist yet.
    const own = listOutcomes(config, node.nodeType, {}, missing);
    return own && [...own, CONFIGURATION_FAILED];
  }
  const dynamic = extraOutcomes(type, node);
  if (dynamic) return dynamic;
  return Object.hasOwn(OUTCOMES, type) ? OUTCOMES[type] : undefined;
}
/** The outcome a ConfigProviderNode adds to those of the node it wraps. */
const CONFIGURATION_FAILED = "CONFIGURATION_FAILED";
const CONFIG_PROVIDER_SOURCE = "docs/api/25-journey-runtime.md (Configuration Provider, 2026-12-27)";
const WRAPPED_MEASURED = ["MessageNode", "SetStateNode", "ModifyAuthLevelNode", "UsernameCollectorNode"];
/** Nodes that hold a script or other nodes: what a script-built configuration of one does is unmeasured. */
const WRAPPED_REFUSED = ["ScriptedDecisionNode", "InnerTreeEvaluatorNode", "PageNode"];
/** Whole numbers a wrapped type requires; AM reads one from text too. */
const WRAPPED_NUMBERS: Readonly<Record<string, readonly string[]>> = { ModifyAuthLevelNode: ["authLevelIncrement"] };
/** The configuration AM makes of a provider script's `config` for a node type; null when it cannot. */
function wrappedConfig(type: string, config: NodeDocument, missing: (name: string) => never): NodeDocument | null {
  if (ESV_PLACEHOLDER.test(JSON.stringify(config))) missing("an ESV placeholder in a ConfigProviderNode script's config");
  const out: Record<string, unknown> = { ...config };
  for (const key of WRAPPED_NUMBERS[type] ?? []) {
    const value = out[key];
    const number = typeof value === "string" && /^[+-]?\d+$/.test(value) ? Number(value) : value;
    if (typeof number !== "number") return null;
    const whole = Math.trunc(number) + 0;
    if (Math.abs(whole) > 0x7fffffff) missing(`a ConfigProviderNode script's ${key} out of range`);
    out[key] = whole;
  }
  if (type === "SetStateNode" && !Object.hasOwn(out, "attributes")) out.attributes = {};
  return out as NodeDocument;
}
/** Why a LIBRARY script cannot be run here, as a decision script's checks say it. */
function unusableLibrary(script: ScriptDocument): string | undefined {
  if (script.language && script.language !== "JAVASCRIPT") return `script language: ${script.language}`;
  return script.evaluatorVersion === "2.0" ? undefined : `script evaluatorVersion: ${script.evaluatorVersion}`;
}
/** The config's LIBRARY scripts keyed by script name: the decoded body, or why requiring it is a fault. One with no name cannot be required. */
function libraryBodies(config: JourneyConfig): { libraries: Record<string, string>; unusable: Record<string, string> } {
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
const PLACEHOLDER = new RegExp(ESV_PLACEHOLDER.source, "g");
/**
 * A node's configuration with its ESV placeholders resolved from the configured ESVs. The tenant
 * wraps some fields as `{"$string": "&{esv.x}"}` / `{"$int": ...}` / `{"$bool": ...}` (docs/api/09-journeys.md): the
 * wrapper is read through, and a literal in one stays itself. A placeholder with no configured
 * value is missing behaviour: guessing one would make a field read as text it never held.
 */
/** How many times this journey has been to a declared node. */
const visits = (state: State, id: string): number =>
  state.declaredVisits && Object.hasOwn(state.declaredVisits, id) ? state.declaredVisits[id]! : 0;

function resolveEsv(
  config: NodeDocument,
  esv: Readonly<Record<string, string | null>>,
  missing: (name: string) => never,
  /** Whether `&{esv.x|default}` falls back to its default: measured for a tree's `enabled` only. */
  defaults = false,
): NodeDocument {
  const text = (value: string): string =>
    value.replace(PLACEHOLDER, (all, name: string) => {
      const found = Object.hasOwn(esv, `esv.${name}`) ? esv[`esv.${name}`] : undefined;
      if (defaults && typeof found !== "string" && all.includes("|")) return all.slice(all.indexOf("|") + 1, -1);
      if (typeof found !== "string") missing(`ESV placeholder not configured: esv.${name}`);
      return found;
    });
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$string" && typeof (value as Document).$string === "string")
      return text((value as { $string: string }).$string);
    if (keys.length === 1 && keys[0] === "$int" && typeof (value as Document).$int === "string") {
      const written = text((value as { $int: string }).$int).trim();
      // The tenant refuses a non-integer at write time (500, measured), so none reaches a run.
      if (!/^-?\d+$/.test(written)) missing("ESV placeholder resolved to a non-integer");
      return Number(written);
    }
    // Measured on a node-designer BOOLEAN property: Java's parseBoolean, so any text but "true" in any case is false.
    if (keys.length === 1 && keys[0] === "$bool" && typeof (value as Document).$bool === "string")
      return text((value as { $bool: string }).$bool).trim().toLowerCase() === "true";
    return Object.fromEntries(keys.map((key) => [key, walk((value as Document)[key])]));
  };
  return walk(config) as NodeDocument;
}
/** Callbacks a script was waiting on when an authId without callbacks re-ran it: every list of one, two or three. */
const RERUN_MEASURED: ReadonlySet<string> = new Set([
  "RedirectCallback",
  "NameCallback",
  "HiddenValueCallback",
  "TextOutputCallback",
  "TextInputCallback",
  "PasswordCallback",
  "ChoiceCallback",
  "ConfirmationCallback",
]);
/** Collectors, alone or in a Page, that an authId without callbacks showed again blank, a rejected answer included. */
const RERUN_COLLECTORS: ReadonlySet<string> = new Set([
  "UsernameCollectorNode",
  "PasswordCollectorNode",
  "ValidatedUsernameNode",
  "ValidatedPasswordNode",
  "PageNode, UsernameCollectorNode",
  "PageNode, PasswordCollectorNode",
  "PageNode, UsernameCollectorNode, PasswordCollectorNode",
  "PageNode, ValidatedUsernameNode, PasswordCollectorNode",
  "PageNode, ValidatedUsernameNode, ValidatedPasswordNode",
]);
/** Of the session properties AM owns, the ones a script's putSessionProperty was measured to fail on. */
const SESSION_OWNED_MEASURED = ["UserId", "AuthLevel", "Service", "Locale"];
/**
 * Measured: a page whose only child is one of these nodes leaves no pageNodeCallbacks at all
 * (doc 25, "Nodes as Page children"; the one-time password and choice nodes 2026-11-25).
 */
function lonePageChild(nodes: readonly unknown[]): boolean {
  const only = nodes.length === 1 ? nodes[0] : undefined;
  return (
    isDocument(only) &&
    [
      "MessageNode",
      "GetAuthenticatorAppNode",
      "OneTimePasswordCollectorDecisionNode",
      "ChoiceCollectorNode",
    ].includes(String(only.nodeType))
  );
}
/** Whether the request names a language, which makes a choice between locales unmeasured. */
function acceptsLanguage(request: AuthenticateRequest): boolean {
  return Object.keys(request.headers ?? {}).some((h) => h.toLowerCase() === "accept-language");
}
function mergeSession(before: SessionDelta | undefined, next: SessionDelta): SessionDelta {
  return {
    ...before,
    ...next,
    ...(before?.properties || next.properties
      ? { properties: { ...before?.properties, ...next.properties } }
      : {}),
  };
}
const PAGE_CHILDREN_SOURCE = "docs/api/25-journey-runtime.md (Page header, no-callback pages and extra children, 2026-11-25)";
const OTP_PAGE_SOURCE =
  "docs/api/25-journey-runtime.md (One Time Password Collector Decision and Choice Collector as Page children, 2026-11-25)";
/**
 * What doc 25 measured about a Page re-sent for each kind of rejecting child, keyed by the child's
 * type, and for an Attribute Collector by its rejection cause too: a blank required value (re-sent
 * with empty failedPolicies, on a mixed page) differs from a policy failure (non-empty
 * failedPolicies, measured only on a lone Attribute Collector).
 */
const BLANK_COLLECTOR_RETRY =
  "a blank username or password re-sends the whole page, with the accepted username echoed and the password never";
const PAGE_RETRY_EVIDENCE: Record<string, { readonly behavior: string; readonly source: string }> = {
  AttributeCollectorNode: {
    behavior: "required empty attribute re-sends the whole page with echoed values and empty failedPolicies",
    source: SOURCE,
  },
  AcceptTermsAndConditionsNode: {
    behavior: "a declined terms child re-sends the whole page with the collector's input echoed",
    source: PAGE_CHILDREN_SOURCE,
  },
  OneTimePasswordCollectorDecisionNode: {
    behavior: "an empty one-time password answer sends the same page again, with no outcome",
    source: OTP_PAGE_SOURCE,
  },
  ValidatedUsernameNode: {
    behavior: "a validated username that fails a policy, or only asks to be validated, re-sends the whole page, the password never echoed",
    source: "docs/api/25-journey-runtime.md (Validated Username, 2026-12-24)",
  },
  DeviceProfileCollectorNode: {
    behavior: "an empty device profile answer sends the same page again",
    source: "docs/api/25-journey-runtime.md (Device nodes, 2026-12-27)",
  },
  UsernameCollectorNode: { behavior: BLANK_COLLECTOR_RETRY, source: RESPONSE_SOURCE },
  PasswordCollectorNode: { behavior: BLANK_COLLECTOR_RETRY, source: RESPONSE_SOURCE },
};
/** The rejection key for an Attribute Collector whose re-sent callbacks carry a failed policy. */
const ATTRIBUTE_POLICY_FAILURE = "AttributeCollectorNode policy failure";
const ECHO_MEASURED_WITH = new Set(["AttributeCollectorNode", "AcceptTermsAndConditionsNode", "PasswordCollectorNode", "ValidatedUsernameNode"]);

/** Whether a username callback is answered with a number or a boolean. */
function notText(callback: unknown): boolean {
  if (!isDocument(callback) || !USERNAME_CALLBACKS.includes(String(callback.type)) || !Array.isArray(callback.input)) return false;
  const [first] = callback.input;
  return isDocument(first) && (typeof first.value === "number" || typeof first.value === "boolean");
}

export class JourneyEmulator {
  readonly config: JourneyConfig;
  readonly idm: IdmEmulator;
  private readonly runner: RhinoRunner;
  private readonly options: JourneyOptions;
  private readonly declared: Readonly<Record<string, DeclaredOutcome | readonly DeclaredOutcome[]>>;
  private readonly esv: Readonly<Record<string, string | null>>;
  private readonly evidence = new Evidence();
  private readonly nodes: JourneyNodes;
  private failures = new EmulationFailureJournal();
  private key = randomBytes(32);
  private snapshots = new Map<string, State>();
  /** LIBRARY scripts by name: `require(name)` resolves a library by its script name. */
  private readonly libraries: ReturnType<typeof libraryBodies>;
  /** Cookies whose session a completed journey replaced; AM no longer knows them. */
  private ended = new Set<string>();
  /** Sessions AM holds, by token: the `sessions` fixtures and those of the journeys that succeeded. */
  private live = new Map<string, LiveSession>();
  private readonly tokens: OAuth;
  private logs: JourneyLogs | undefined;
  private readonly devices: DeviceProfiles = new Map();
  /** The device profiles AM holds for a user `_id`, oldest first: a copy. */
  deviceProfiles(userId: string): DeviceProfile[] {
    return structuredClone(this.devices.get(userId) ?? []);
  }
  constructor(
    config: JourneyConfig,
    runner: RhinoRunner,
    idm: IdmEmulator,
    options: JourneyOptions = {},
  ) {
    this.config = config;
    this.runner = runner;
    this.idm = idm;
    this.libraries = libraryBodies(config);
    this.declared = declaredOutcomes(options.declaredOutcomes);
    this.esv = esvByFullName(options.esv);
    const nowNs = options.now;
    for (const [user, profiles] of Object.entries(options.deviceProfiles ?? {}))
      this.devices.set(user, structuredClone(profiles) as DeviceProfile[]);
    this.nodes = new JourneyNodes(idm, this.evidence, (name) => this.missing(name), {
      now: nowNs ? () => Number(nowNs() / 1_000_000n) : Date.now,
      declared: (nodeId, visits) => (Object.hasOwn(this.declared, nodeId) ? this.visit(nodeId, visits).outcome : undefined),
      devices: this.devices,
      ...(options.termsAndConditions ? { terms: options.termsAndConditions } : {}),
    }, options.passwordPolicy, options.attributePolicies);
    for (const tree of Object.values(config.trees))
      for (const [id, node] of Object.entries(tree.nodes)) {
        if (
          Object.hasOwn(this.declared, id) &&
          EMULATED.includes(node.nodeType) &&
          !STUB_TYPES.includes(node.nodeType)
        )
          throw new TypeError(`declared outcome for emulated node: ${node.nodeType}/${id}`);
      }
    for (const [type, configs] of Object.entries(config.nodes))
      if (EMULATED.includes(type) && !STUB_TYPES.includes(type))
        for (const id of Object.keys(configs)) {
          if (Object.hasOwn(this.declared, id))
            throw new TypeError(`declared outcome for emulated node: ${type}/${id}`);
        }
    if (options.logSink)
      this.logs = new JourneyLogs({
        sink: options.logSink,
        ...(options.now ? { now: options.now } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
        ...(options.latencyMs ? { latencyMs: options.latencyMs } : {}),
      });
    this.options = {
      ...options,
      declaredOutcomes: this.declared,
      esv: this.esv,
      sessions: structuredClone(options.sessions ?? {}),
    };
    for (const [token, properties] of Object.entries(this.options.sessions!))
      this.live.set(token, liveSession(properties as Record<string, string>, this.nowMs(), true));
    this.tokens = new OAuth({
      config, idm, evidence: this.evidence, secrets: options.oauthSecrets ?? {},
      missing: (name) => this.missing(name),
      now: () => this.nowMs(),
      origin: (request) => new URL(request.url ?? options.origin ?? DEFAULT_ORIGIN),
      resolve: (value) => resolveEsv({ value } as unknown as NodeDocument, this.esv, (name) => this.missing(name)).value,
      session: (request, token) => this.oauthSession(request, token),
      live: (token) => this.liveSession(token),
      run: (id, script) => this.oauthScript(id, script),
    });
    if (!Number.isSafeInteger(options.timeoutMs ?? 10000) || (options.timeoutMs ?? 10000) < 0)
      throw new TypeError("timeoutMs must be a nonnegative integer");
    if (
      !Number.isSafeInteger(options.maxTransitions ?? 1000) ||
      (options.maxTransitions ?? 1000) < 1
    )
      throw new TypeError("maxTransitions must be a positive integer");
    if (options.esvUndeclared !== undefined && options.esvUndeclared !== "error" && options.esvUndeclared !== "absent")
      throw new TypeError('esvUndeclared must be "error" or "absent"');
  }
  fork(): JourneyEmulator {
    const fork = new JourneyEmulator(this.config, this.runner, this.idm.fork(), this.options);
    fork.key = Buffer.from(this.key);
    fork.snapshots = structuredClone(this.snapshots);
    fork.ended = new Set(this.ended);
    // A fixture's properties stay the ones a journey reads back.
    for (const [token, session] of this.live)
      fork.live.set(token, { ...session, properties: session.fixture ? fork.options.sessions![token] as Record<string, string> : { ...session.properties } });
    fork.tokens.inherit(this.tokens);
    fork.failures = this.failures;
    fork.logs = this.logs;
    fork.devices.clear();
    for (const [user, profiles] of this.devices) fork.devices.set(user, structuredClone(profiles));
    return fork;
  }
  get emulationFailures() {
    return this.failures.entries;
  }
  private missing(name: string, hint = ""): never {
    this.evidence.add("missing", name);
    throw new EmulationFailure({
      kind: "missing",
      message: `Missing journey behavior: ${name}${hint}`,
      missing: [name],
    });
  }
  private measured(name: string): void {
    this.evidence.measured(name, SOURCE);
  }
  private measuredTransaction(name: string): void {
    this.evidence.measured(name, PINNED_SOURCE);
  }
  private nowMs(): number {
    return this.options.now ? Number(this.options.now() / 1_000_000n) : Date.now();
  }
  request(request: AuthenticateRequest): Promise<AuthenticateResult> {
    const { authIndexType, authIndexValue } = request.query;
    // An advice is read below, where one that authorize never gave is a fault.
    const tree = authIndexType === "composite_advice" ? "the journey of a transaction" : authIndexValue;
    const log = this.logs?.begin(request, this.config.realm);
    return this.answered(`authenticate ${tree}`, () => {
      log?.attempt();
      return this.authenticate(request, log);
    }, (status) => log?.outcome(status, tree));
  }
  /** A call of one of the realm's OAuth2 endpoints: `authorize`, `access_token` or `userinfo`. It leaves no log record. */
  requestOAuth(request: OAuthRequest): Promise<AuthenticateResult> {
    return this.answered(`${request.method} ${request.path}`, () => this.tokens.request(request));
  }
  /**
   * Exchanges the session a journey ended with (its `tokenId`) for tokens, as an application does by the
   * authorization code flow: `authorize`, then `access_token`. The realm's or client's access token and claims
   * scripts run. A refusal at `authorize` is reported with the parameters it sends to the redirect URI as the body.
   */
  async exchangeSession(
    session: string,
    options: { clientId: string; scopes: readonly string[]; redirectUri?: string; nonce?: string; state?: string },
  ): Promise<SessionExchange> {
    const at = (endpoint: string): string => `/am/oauth2/realms/root/realms/${this.config.realm}/${endpoint}`;
    let redirect: { redirect_uri?: string } = {};
    const authorized = await this.answered(`exchangeSession for ${options.clientId}`, () => {
      const uri = options.redirectUri ?? this.tokens.redirectUri(options.clientId);
      if (uri !== undefined) redirect = { redirect_uri: uri };
      return this.tokens.request({ method: "POST", path: at("authorize"), form: {
        client_id: options.clientId, response_type: "code", scope: options.scopes.join(" "), decision: "allow", csrf: session, ...redirect,
        ...(options.nonce === undefined ? {} : { nonce: options.nonce }), ...(options.state === undefined ? {} : { state: options.state }),
      } }, session);
    });
    const location = authorized.headers?.location;
    const answered = location === undefined ? undefined : Object.fromEntries(new URL(location).searchParams);
    if (!answered || answered.code === undefined)
      return { status: authorized.status, body: answered ?? authorized.body, provenance: authorized.provenance };
    const secret = this.options.oauthSecrets?.[options.clientId];
    const basic = this.tokens.sendsBasic(options.clientId);
    const result = await this.requestOAuth({ method: "POST", path: at("access_token"),
      ...(basic ? { headers: { Authorization: [`Basic ${Buffer.from([options.clientId, secret ?? ""].map(encodeURIComponent).join(":")).toString("base64")}`] } } : {}),
      form: { grant_type: "authorization_code", code: answered.code, ...redirect, ...(basic ? {} : { client_id: options.clientId, ...(secret === undefined ? {} : { client_secret: secret }) }) } });
    const token = (name: string): Document | undefined => {
      const text = isDocument(result.body) ? result.body[name] : undefined;
      return typeof text === "string" ? decodeJwt(text) : undefined;
    };
    const idToken = token("id_token"), accessToken = token("access_token");
    return { status: result.status, body: result.body, ...(idToken ? { idToken } : {}), ...(accessToken ? { accessToken } : {}),
      provenance: [...authorized.provenance, ...result.provenance] };
  }
  /** The session an OAuth2 request's cookie names, or `token` where the caller names it. */
  private oauthSession(request: OAuthRequest, token?: string): { token: string; live: LiveSession } | undefined {
    if (token === undefined && !this.options.cookieName && Object.values(request.cookies ?? {}).some((value) => this.live.has(value)))
      this.missing("session cookie name not supplied");
    const named = token ?? request.cookies?.[this.options.cookieName ?? ""];
    const live = named === undefined ? undefined : this.liveSession(named);
    return live && { token: named!, live };
  }
  /** A session that has neither been replaced nor run out. */
  private liveSession(token: string): LiveSession | undefined {
    const session = this.ended.has(token) ? undefined : this.live.get(token);
    for (const key of ["maxSessionTime", "maxIdleTime"] as const) if (session?.[key] === 0) this.missing(`the end of a session whose ${key} is 0`);
    return session && !sessionEnded(session, this.nowMs(), this.evidence) ? session : undefined;
  }
  /** Runs `work` in one evidence scope, and turns an emulation failure into the reply that reports it. */
  private answered(what: string, work: () => Promise<Omit<AuthenticateResult, "provenance">>, done?: (status: number) => void): Promise<AuthenticateResult> {
    return this.failures.run(what, async () => {
      const { value, provenance } = await this.evidence.run(async () => {
        try {
          return await this.idm.withIds(this.options.idmIds, work);
        } catch (error) {
          const fatal = emulationFailure(error) ?? {
            kind: "internal" as const,
            message: String(error),
          };
          for (const name of fatal.missing ?? []) this.evidence.add("missing", name);
          this.failures.record(fatal, what);
          return {
            status: fatal.kind === "missing" ? 501 : 500,
            body: {
              code: fatal.kind === "missing" ? 501 : 500,
              reason: "Emulation Failure",
              message: fatal.message,
            },
            emulation: fatal,
          };
        }
      });
      done?.(value.status);
      return { ...value, provenance };
    });
  }
  private measuredResponse(name: string): void {
    this.evidence.measured(name, RESPONSE_SOURCE);
  }
  /**
   * The 401 of a journey that reached its Failure node. Shared `failureUrl`, whoever wrote it, goes
   * out as `detail.failureUrl`. A throw or an undeclared outcome never gets here: AM sends those
   * without a `detail`.
   */
  private failed(state: State): Omit<AuthenticateResult, "provenance"> {
    const url = Object.hasOwn(state.shared, "failureUrl") ? state.shared.failureUrl : undefined;
    const reply = this.error(401, state.errorMessage ?? "Login failure");
    if (url === undefined) return reply;
    this.measuredResponse(
      "shared failureUrl (from SetFailureUrlNode or a script's putShared) is sent verbatim as detail.failureUrl on the 401 of a journey that reached Failure; null sends no detail and a number is 400 Bad Request",
    );
    if (url === null) return reply;
    if (typeof url === "number") return this.error(400, "Bad Request");
    if (typeof url !== "string" || url === "")
      this.missing("shared failureUrl that is an empty string, a boolean, a list or a map");
    return { ...reply, body: { ...(reply.body as Document), detail: { failureUrl: url } } };
  }
  private error(status: number, message: string): Omit<AuthenticateResult, "provenance"> {
    return {
      status,
      body: {
        code: status,
        reason: status === 400 ? "Bad Request" : "Unauthorized",
        message,
      },
    };
  }
  private empty(): Omit<AuthenticateResult, "provenance"> {
    return { status: 500, body: null, rawBody: "" };
  }
  private snapshot(state: State): string {
    const id = randomUUID();
    if (state.errorMessage !== null)
      this.evidence.assumed("action error message persists across node and callback boundaries");
    this.evidence.assumed(
      "authId uses a random snapshot id and HMAC-SHA256; forks copy snapshots and share signing credentials",
    );
    const stored = structuredClone({
      ...state,
      provenance: this.evidence.entries(),
    });
    for (const frame of stored.frames) {
      frame.transient = {};
      delete frame.javaMap;
    }
    // Doc 25 probes: after a callback round trip, shared objectAttributes prints
    // in Java-map form whoever wrote it, a script included.
    stored.javaMap = isDocument(stored.shared.objectAttributes);
    this.snapshots.set(id, stored);
    return `${id}.${createHmac("sha256", this.key).update(id).digest("base64url")}`;
  }
  private restore(token: string): State | undefined {
    const [id, mac, extra] = token.split(".");
    if (!id || !mac || extra !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(mac)) return undefined;
    const expected = createHmac("sha256", this.key).update(id).digest("base64url");
    if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected)))
      return undefined;
    const snapshot = this.snapshots.get(id);
    return snapshot ? structuredClone(snapshot) : undefined;
  }
  /**
   * The session of the request's own cookie, on a first request and on each answer alike: a cookie
   * dropped, replaced or first presented on an answer is dropped, replaced or presented to the
   * script (doc 25, 2026-12-24). Returns AM's answer when the journey does not run.
   */
  private session(
    name: string,
    tree: TreeDocument,
    state: State,
    request: AuthenticateRequest,
    resumed: boolean,
  ): Omit<AuthenticateResult, "provenance"> | undefined {
    delete state.existingSession;
    const cookieName = this.options.cookieName;
    // Cookies reach nodes and scripts whatever their names. Without `cookieName` the emulator cannot say
    // which one is the session's, so it refuses only a request that carries a known session's value.
    const sessionValues = Object.keys(this.options.sessions ?? {});
    if (
      !cookieName &&
      Object.values(request.cookies ?? {}).some((value) => sessionValues.includes(value))
    )
      this.missing("session cookie name not supplied");
    const cookie = cookieName ? request.cookies?.[cookieName] : undefined;
    if (!cookie) return undefined;
    if (this.ended.has(cookie)) {
      this.measuredResponse(
        "the cookie of a session that a completed journey replaced is as good as none: existingSession is undeclared",
      );
      return undefined;
    }
    const sessions = this.options.sessions;
    if (!sessions || !Object.hasOwn(sessions, cookie))
      this.missing("existingSession cookie not supplied in session fixtures");
    const session = structuredClone(sessions[cookie]) as Record<string, string>;
    state.existingSession = session;
    this.evidence.assumed(
      "existingSession is the caller-supplied complete cookie session snapshot",
    );
    const reply = state.transaction === undefined ? this.alreadyAuthenticated(name, tree, session, request, state, resumed) : undefined;
    if (!reply) this.sessionUser(session, state);
    return reply;
  }
  /**
   * AM puts the session's user into shared state on every request that carries a session, where the
   * journey has no `username` key of its own; one that is null or blank stays (doc 25, 2026-12-24).
   */
  private sessionUser(session: Readonly<Record<string, string>>, state: State): void {
    if (Object.hasOwn(state.shared, "username")) return;
    if (session.UserToken === undefined)
      this.missing("shared username under a session: the sessions fixture needs UserToken");
    this.measuredResponse(
      "a request that carries a session puts the session's UserToken in shared username when the journey has not set one, first request and answer alike, and later requests keep it",
    );
    state.shared.username = session.UserToken;
    state.sessionUser = { ...session };
  }
  /**
   * AM's answer to a request whose session came from this same journey: it does not run, or run on.
   * `mustRun` on the tree or `ForceAuth=true` makes it run; so does a session from another journey.
   * Nothing is read from an answer it ends, whose `authId` stays good. Undefined when the journey runs.
   */
  private alreadyAuthenticated(
    name: string,
    tree: TreeDocument,
    session: Readonly<Record<string, string>>,
    request: AuthenticateRequest,
    state: State,
    resumed: boolean,
  ): Omit<AuthenticateResult, "provenance"> | undefined {
    this.tree(name);
    // Only "true", in any case, forces: "false", "", "1", "yes" and " true" do not (measured).
    const sent = request.query.ForceAuth;
    if (sent !== undefined && typeof sent !== "string") this.missing("ForceAuth that is not one value");
    const value = sent?.toLowerCase();
    const asked = value === undefined ? undefined : value === "true";
    if (!resumed && asked) state.forced = true;
    if (session.Service === undefined) {
      this.evidence.assumed(
        "a session snapshot with no Service came from another journey, so this one runs; the tenant's own sessions always name theirs",
      );
      return undefined;
    }
    this.measuredResponse(
      "a request, first or answering, that carries a session this same journey made does not run the journey and answers 200 with an empty tokenId, unless its tree sets mustRun or ForceAuth is true: on the request itself or, for an answer that sends none, on a first request that carried a session; a session from another journey never stops it",
    );
    // A session that several journeys made names them all, "/alpha:second|first", and stops each.
    const makers = session.Service.split("|").map((maker) =>
      maker.startsWith(`/${this.config.realm}:`) ? maker.slice(this.config.realm.length + 2) : maker,
    );
    if (!makers.includes(name) || tree.mustRun === true) return undefined;
    if (resumed && state.forced && value !== undefined && value !== "true" && value !== "false")
      this.missing(`ForceAuth value on an answer to a forced journey: ${sent}`);
    if (asked ?? state.forced ?? false) return undefined;
    if (this.config.realm !== "alpha") this.missing(`session success realm: ${this.config.realm}`);
    return {
      status: 200,
      body: { tokenId: "", successUrl: "/enduser/?realm=/alpha", realm: "/alpha" },
    };
  }
  /**
   * Whether a journey that succeeds under a session does so as that session's user. AM reads only the
   * shared `username`, which it filled from a session itself if no script did (see `sessionUser`);
   * `_id` is never looked at.
   */
  private sameUser(tree: string, session: Readonly<Record<string, string>>, shared: Document): boolean {
    this.measuredResponse(
      "a journey that succeeds under an existing session must have that session's user in shared username, and fails with 401 Login failure when it names another; shared _id is not compared",
    );
    const fold = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : undefined);
    const username = fold(shared.username);
    const [name, id] = [fold(session.UserToken), fold(session.UserId)];
    const [is, sent] = [session.UserId ?? session.UserToken, shared.username].map((one) => this.identity(tree, one));
    // The records are asked first: UserToken keeps the login's text, and a user renamed since then
    // passes with the new name and not with that one.
    if (is !== undefined) {
      this.measuredResponse(
        "after a rename the old session's user is named by the new userName or the _id; the old name, which UserToken still holds, is a 401",
      );
      return is === sent;
    }
    if (sent !== undefined && id !== undefined) {
      if (fold(sent) !== id && username === name)
        this.missing(`whose session it is: the sessions fixture's UserId is not the _id of the IDM record its UserToken names (${sent})`);
      return fold(sent) === id;
    }
    // Neither is on record, so the fixture says it: the userName is UserToken and the _id is UserId.
    if (username !== undefined && (username === name || username === id)) return true;
    // A login by `_id` leaves the `_id` in UserToken too, and then only the user's record says the name.
    if (name === undefined || id === undefined || name === id)
      this.missing("whose session it is: the sessions fixture needs both UserToken and UserId, or the user must be in the IDM records");
    return false;
  }
  /** The `_id` of the user a name or `_id` belongs to, or undefined when the IDM emulator holds no such user. */
  private identity(tree: string, name: unknown): string | undefined {
    if (typeof name !== "string") return undefined;
    const ids = this.idm.identities(this.config.tree(tree)?.identityResource ?? `managed/${this.config.realm}_user`, name);
    if (ids.length > 1) this.missing(`a username that several users answer to: ${name}`);
    return ids[0];
  }
  /** The scripted decision or collector the journey waits at, or the Page and its children. */
  private waitingAt(state: State): readonly string[] | undefined {
    const frame = state.frames.at(-1);
    const type = frame && this.config.tree(frame.tree)?.nodes[frame.node]?.nodeType;
    if (!frame || !type) return undefined;
    if (type === "ScriptedDecisionNode" || RERUN_COLLECTORS.has(type)) return [type];
    const children = type === "PageNode" ? this.config.node(type, frame.node)?.nodes : undefined;
    return Array.isArray(children)
      ? [type, ...children.map((child) => (isDocument(child) ? String(child.nodeType) : ""))]
      : undefined;
  }
  /** Which of the pending callbacks a Validated Username sent. */
  private waitingUsernames(state: State): ReadonlySet<number> {
    const [type, ...children] = (state.pending && this.waitingAt(state)) ?? [];
    if (type === "ValidatedUsernameNode") return new Set([0]);
    const senders = (state.page?.counts ?? []).flatMap((count, child) => Array<string | undefined>(count).fill(children[child]));
    return new Set(senders.flatMap((sender, index) => (sender === "ValidatedUsernameNode" ? [index] : [])));
  }
  /**
   * An inner tree's script failing fails the whole journey with 401 (doc 25, 2026-12-24), measured
   * for an evaluator without its error outcome.
   */
  private innerFailure(state: State): void {
    for (const frame of state.frames.slice(0, -1)) {
      const type = this.config.tree(frame.tree)?.nodes[frame.node]?.nodeType;
      if (type && this.config.node(type, frame.node)?.displayErrorOutcome)
        this.missing("inner tree failure with displayErrorOutcome");
    }
    if (state.frames.length > 1)
      this.measuredResponse(
        "a throw or an undeclared outcome in an inner tree's script fails the whole journey with 401 Login failure",
      );
  }
  private tree(name: string): TreeDocument {
    const tree = this.config.tree(name);
    if (!tree) this.missing(`inner tree configuration: ${name}`);
    // `staticNodes` is the editor's layout and has no runtime meaning; `mustRun` matters only to a
    // request that carries a session (see `authenticate`).
    if (tree.mustRun !== undefined && typeof tree.mustRun !== "boolean")
      this.missing("tree mustRun that is not a boolean");
    for (const flag of ["noSession", "transactionalOnly"])
      if (tree[flag]) this.missing(`tree ${flag}`);
    for (const flag of ["maximumIdleTime", "maximumSessionTime", "treeTimeout"])
      if (Object.hasOwn(tree, flag)) this.missing(`tree ${flag}`);
    if (!this.enabled(tree)) this.missing("disabled inner tree behavior");
    return tree;
  }
  /**
   * Whether a journey runs. `enabled` is a boolean or `{"$bool": "<text>"}`, whose ESV placeholders
   * are resolved here; the tenant refuses any other shape, and an ESV it does not have, at write time.
   */
  private enabled(tree: TreeDocument): boolean {
    const { enabled } = tree;
    if (enabled === undefined) return true;
    const value = resolveEsv({ enabled: enabled as NodeDocument[string] }, this.esv, (name) => this.missing(name), true).enabled;
    if (typeof value !== "boolean" || typeof enabled === "string") this.missing("tree enabled that is not a boolean");
    return value;
  }
  private async authenticate(
    request: AuthenticateRequest,
    log?: RequestLog,
  ): Promise<Omit<AuthenticateResult, "provenance">> {
    if (
      request.method !== "POST" ||
      ![
        "authenticate",
        "/authenticate",
        `/am/json/realms/root/realms/${this.config.realm}/authenticate`,
      ].includes(request.path)
    )
      this.missing(`journey REST route: ${request.method} ${request.path}`);
    const { authIndexType, authIndexValue } = request.query;
    const advised = authIndexType === "composite_advice" ? this.tokens.advised(authIndexValue) : undefined;
    if (!advised && authIndexType !== "service") this.missing(`authIndexType: ${authIndexType}`);
    if (advised && log) this.missing("the log of a journey that a transaction asks for");
    let body: JsonValue = request.body ?? {};
    if (request.rawBody !== undefined) {
      try {
        body = JSON.parse(request.rawBody) as JsonValue;
      } catch {
        this.missing("authenticate invalid JSON body");
      }
    }
    if (!isDocument(body)) this.missing("authenticate request body shape");
    if (advised?.session !== undefined) {
      if (Object.keys(request.cookies ?? {}).length) this.missing("a transaction's journey asked for again, with a cookie");
      this.measuredTransaction("the advice of a transaction whose journey is done is a 500, Unable to approve transaction, with the authId of another run of it too");
      return this.error(500, "Unable to approve transaction");
    }
    const name = advised?.tree ?? authIndexValue;
    const tree = this.config.tree(name);
    this.measured("unknown and innerTreeOnly direct journeys return No Configuration found");
    if (!tree || tree.innerTreeOnly) return this.error(400, "No Configuration found");
    if (!this.enabled(tree)) {
      this.evidence.measured("a disabled journey returns No Configuration found", "docs/api/25-journey-runtime.md (a journey's enabled, 2026-12-27)");
      return this.error(400, "No Configuration found");
    }
    let state: State;
    if (Object.hasOwn(body, "authId")) {
      if (typeof body.authId !== "string")
        return this.error(400, "Authentication Error: Invalid AuthId Signature");
      const restored = this.restore(body.authId);
      this.measured("corrupted authId returns Invalid AuthId Signature");
      if (!restored || restored.frames[0]?.tree !== name)
        return this.error(400, "Authentication Error: Invalid AuthId Signature");
      if (restored.transaction !== advised?.id) this.missing("an authId sent back with another transaction's advice, or without its own");
      state = restored;
      for (const entry of restored.provenance ?? [])
        this.evidence.add(entry.kind, entry.behavior, entry.source);
      delete state.provenance;
      const reply = this.session(name, tree, state, request, true);
      if (reply) return reply;
      this.measured(
        "stale callback authId replay is accepted, one whose answer logged in included, with or without the session that answer replaced; it starts from the shared state its authId was issued with, and transient is dropped",
      );
      this.evidence.assumed(
        "authId uses a random snapshot id and HMAC-SHA256; forks copy snapshots and share signing credentials",
      );
    } else {
      state = {
        shared: { realm: `/${this.config.realm}`, authLevel: 0 },
        frames: [
          {
            tree: name,
            node: tree.entryNodeId,
            transient: { maxAuthenticationSessionDuration: 300000 },
          },
        ],
        errorMessage: null,
        ...(advised ? { transaction: advised.id } : {}),
      };
      if (advised) this.measuredTransaction("the advice authorize gives runs the client's journey as authIndexType=service does, under a session the journey made too");
      this.evidence.assumed(
        "initial ambient state assumes shared realm/authLevel 0 and transient maxAuthenticationSessionDuration 300000; duration value and bucket are unmeasured",
      );
      const reply = this.session(name, tree, state, request, false);
      if (reply) return reply;
      if (body.callbacks !== undefined) {
        // Doc 25 measured this with a scripted entry node only.
        const entry = tree.nodes[tree.entryNodeId]?.nodeType;
        if (
          Array.isArray(body.callbacks) &&
          body.callbacks.length &&
          entry !== "ScriptedDecisionNode"
        )
          this.missing(`callbacks without authId to a ${String(entry)} entry node`);
        this.measured("callbacks without authId start a fresh journey and reach its first node");
      }
    }
    if (log && this.logs) {
      state.tracking ??= this.logs.nextId();
      log.tracking = state.tracking;
    }
    const rootTree = state.frames[0]?.tree ?? name;
    const usernames = this.waitingUsernames(state);
    if (Array.isArray(body.callbacks) && body.callbacks.some((callback, index) => usernames.has(index) && notText(callback))) {
      this.evidence.measured("a number or a boolean answering a validated username is 400 Bad Request", "docs/api/25-journey-runtime.md (Validated Username, 2026-12-24)");
      return this.error(400, "Bad Request");
    }
    let submitted = fromWire(body.callbacks, (name) => this.missing(name), usernames);
    const senders =
      state.pending && body.callbacks === undefined ? this.waitingAt(state) : undefined;
    if (state.pending && senders) {
      // The browser that followed a RedirectCallback has only the authId to come back with.
      const rerun =
        "an authId sent back without callbacks re-runs a scripted decision, a collector or a Page as on its first pass, with shared state, an error message and session properties kept, and transient state and rejected answers gone";
      const sent = state.pending.map((callback) => callback.type);
      const from = senders.join(", ");
      const collected = from === "PageNode, UsernameCollectorNode, ScriptedDecisionNode" ? 1 : 0;
      const root = state.frames.length === 1;
      const tried =
        (root && RERUN_COLLECTORS.has(from)) ||
        ((from === "ScriptedDecisionNode" ||
          (root && (collected || from === "PageNode, ScriptedDecisionNode"))) &&
          (sent.every((type) => RERUN_MEASURED.has(type))
            ? sent.length <= (root && senders.length === 1 ? 3 : 2 + collected)
            : root && senders.length === 1 && sent.join() === "PollingWaitCallback"));
      if (!tried)
        this.evidence.assumed(
          `${rerun}; measured for a script sending up to three callbacks (two in an inner tree), a Page of one with or without a Username Collector before it, and a few collectors, not for ${sent.join(", ")} from ${from}`,
        );
      else this.measuredResponse(rerun);
      delete state.pending;
      delete state.page;
    }
    if (state.pending) {
      const raw = body.callbacks;
      if (!Array.isArray(raw) || raw.length !== state.pending.length)
        this.missing("authenticate callback submission differs from snapshot");
      for (const [index, expected] of state.pending.entries()) {
        const actual = raw[index];
        if (
          !isDocument(actual) ||
          actual.type !== expected.type ||
          JSON.stringify(actual.output) !== JSON.stringify(expected.output)
        )
          this.missing("authenticate callback submission differs from snapshot");
        const names = Array.isArray(actual.input)
          ? actual.input.map((item) => (isDocument(item) ? item.name : null))
          : [];
        if (
          JSON.stringify(names) !== JSON.stringify((expected.input ?? []).map((item) => item.name))
        )
          this.missing("authenticate callback submission differs from snapshot");
      }
      delete state.pending;
    }
    for (let step = 0; step < (this.options.maxTransitions ?? 1000); step++) {
      const frame = state.frames.at(-1);
      if (!frame) throw new Error("journey frame invariant");
      const currentTree = this.tree(frame.tree);
      const inner = state.frames.length > 1;
      if (frame.node === SUCCESS_NODE_ID || frame.node === FAILURE_NODE_ID) {
        const success = frame.node === SUCCESS_NODE_ID;
        if (inner) {
          state.frames.pop();
          const parent = state.frames.at(-1);
          if (!parent) throw new Error("inner frame invariant");
          this.measured(
            "inner success/failure maps to true/false and restores outer transient state",
          );
          // UNMEASURED: whether the inner-tree node writes its own completion record, and under
          // which tree name. It is written here, as the outer tree's, once the inner tree ends.
          const evaluator = this.tree(parent.tree).nodes[parent.node];
          if (evaluator)
            log?.nodeCompleted({
              tree: parent.tree,
              nodeId: parent.node,
              displayName: evaluator.displayName ?? evaluator.nodeType,
              nodeType: evaluator.nodeType,
              outcome: success ? "true" : "false",
              authLevel: state.shared.authLevel,
            });
          const reply = this.advance(state, success ? "true" : "false");
          if (reply) return reply;
          continue;
        }
        this.measured(
          "failure is 401 with action error message; success without a shared username, or with a null or blank one, returns empty 500, under a session too",
        );
        if (!success) {
          log?.treeFailed(rootTree, state.shared.authLevel);
          return this.failed(state);
        }
        // UNMEASURED: an empty 500 writes no tree record here; the tenant's is unread.
        const incoming = state.existingSession;
        const username = state.shared.username;
        if (incoming && !Object.hasOwn(state.shared, "username"))
          this.missing("success under a session after a script removed the shared username");
        if (!username || (typeof username === "string" && !username.trim())) return this.empty();
        if (incoming && !this.sameUser(rootTree, incoming, state.shared)) {
          log?.treeFailed(rootTree, state.shared.authLevel);
          return this.error(401, "Login failure");
        }
        this.evidence.assumed(
          "session tokenId is a local random UUID; principal existence is not modeled",
        );
        if (this.config.realm !== "alpha")
          this.missing(`session success realm: ${this.config.realm}`);
        // The log gives the shared username as it is spelt, and the id of whoever that names. A script
        // may have named somebody other than the session's user when this request has no session.
        const user = incoming ?? state.sessionUser;
        let userId = log && this.identity(rootTree, username);
        if (log) {
          this.measuredResponse(
            "the log of a success has the shared username as its principal, as written, and in userId the _id of the user it names, whatever shared _id holds",
          );
          const named = String(username).toLowerCase();
          if (!userId && [user?.UserToken, user?.UserId].some((one) => one?.toLowerCase() === named)) {
            if (user?.UserId === undefined)
              this.missing("the user a success is logged for: the sessions fixture has no UserId, and the IDM records have no such user");
            userId = user.UserId;
          }
          if (!userId && typeof state.shared._id === "string") {
            if (state.shared._id === user?.UserId)
              this.missing("the log of a success for a username that is not the user shared _id names, and is not in the IDM records");
            this.evidence.assumed(
              "the IDM records have no user of the shared username, so the log takes the user's _id from shared _id",
            );
            userId = state.shared._id;
          }
        }
        const replaced = incoming && request.cookies?.[this.options.cookieName ?? ""];
        if (replaced && state.transaction !== undefined) {
          this.measuredTransaction("a transaction's journey under a session gives a new one and leaves that one alive");
          this.evidence.assumed("the session a transaction's journey gives under another keeps that one's properties and names both journeys in Service, as a journey's that replaces it does");
        } else if (replaced) {
          // Two requests racing under one session: the tenant answered the loser with a 500 once.
          if (this.ended.has(replaced))
            this.missing("a session that another journey replaced while this one was running");
          this.ended.add(replaced);
          this.evidence.assumed(
            "the new session keeps the properties of the one it replaces and names both journeys in Service, as on the tenant, but `session` lists only what this journey put and the new token is no session fixture",
          );
        }
        log?.treeSucceeded(
          rootTree,
          state.shared.authLevel,
          String(username),
          userId,
        );
        const tokenId = randomUUID();
        const session = state.session;
        if (state.transaction !== undefined && !this.tokens.approve(state.transaction, tokenId)) {
          this.measuredTransaction("of two journeys run for one transaction, the second to succeed is a 500, Unable to approve transaction");
          return this.error(500, "Unable to approve transaction");
        }
        // The user is looked up when something asks: a journey may succeed for a name IDM does not hold.
        const service = incoming?.Service?.replace(`/${this.config.realm}:`, "").split("|") ?? [];
        this.live.set(tokenId, liveSession({
          ...incoming, ...session?.properties, UserToken: incoming?.UserToken ?? String(username), AuthLevel: String(state.shared.authLevel ?? 0),
          Service: service.length && !(service.length === 1 && service[0] === rootTree)
            ? `/${this.config.realm}:${[rootTree, ...service.filter((name) => name !== rootTree)].join("|")}` : rootTree,
        }, this.nowMs(), false, session, rootTree));
        return {
          status: 200,
          body: {
            tokenId,
            successUrl: Object.hasOwn(state.shared, "successUrl")
              ? (state.shared.successUrl as JsonValue)
              : "/enduser/?realm=/alpha",
            realm: "/alpha",
          },
          ...(session
            ? {
                session: {
                  properties: session.properties ?? {},
                  ...(session.maxIdleTime !== undefined
                    ? { maxIdleTime: session.maxIdleTime }
                    : {}),
                  ...(session.maxSessionTime !== undefined
                    ? { maxSessionTime: session.maxSessionTime }
                    : {}),
                },
                ...(session.cookie
                  ? {
                      cookies: [
                        {
                          ...session.cookie,
                          domain: new URL(request.url ?? this.options.origin ?? DEFAULT_ORIGIN)
                            .hostname,
                        },
                      ],
                    }
                  : {}),
              }
            : {}),
        };
      }
      const node = currentTree.nodes[frame.node];
      if (!node) this.missing(`tree node reference: ${frame.tree}/${frame.node}`);
      const config = this.config.node(node.nodeType, frame.node);
      if (!config) this.missing(`node configuration: ${node.nodeType}/${frame.node}`);
      if (node.nodeType === "InnerTreeEvaluatorNode") {
        if (typeof config.tree !== "string") this.missing("inner tree target configuration");
        const innerTree = this.tree(config.tree);
        this.measured(
          "inner trees share shared state and use isolated transient state; journey names follow the executing tree; callbacks inside an inner tree resume there, and inner trees nest",
        );
        state.frames.push({
          tree: config.tree,
          node: innerTree.entryNodeId,
          transient: {},
        });
        submitted = [];
        continue;
      }
      const result = await this.execute(
        node.nodeType,
        frame.node,
        config,
        state,
        frame,
        submitted,
        request,
        log,
      );
      if (result.abort) return result.abort;
      if (result.callbacks.length) {
        this.measured(
          "queued callbacks supersede goTo; node re-executes on resume with shared state preserved",
        );
        this.evidence.assumed(
          "basic callback wire envelopes reuse binding effect fields; input defaults use empty strings except HiddenValue id and TextInput defaultText",
        );
        if (result.audit !== undefined)
          this.evidence.assumed(
            "an auditEntryDetail assigned by a script that queues callbacks is dropped, the node not having completed; unmeasured",
          );
        const callbacks = toWire(result.callbacks, (name) => this.missing(name));
        this.numberCallbacks(state, callbacks, result.pageChildren);
        state.pending = callbacks;
        return {
          status: 200,
          body: {
            authId: this.snapshot(state),
            callbacks,
            ...(result.header !== undefined ? { header: result.header } : {}),
            ...(result.description !== undefined ? { description: result.description } : {}),
            ...(result.stage !== undefined ? { stage: result.stage } : {}),
          },
        };
      }
      const outcome = result.outcome;
      const allowed = this.outcomes(node.nodeType, config);
      if (outcome === null || (allowed !== undefined && !allowed.includes(outcome))) {
        this.innerFailure(state);
        this.measured("undeclared node outcome returns 401 Login failure");
        // UNMEASURED: no node record, and a plain "Login failure" tree record, for an outcome the
        // node does not declare.
        log?.treeFailed(rootTree, state.shared.authLevel);
        return this.error(401, "Login failure");
      }
      if (this.options.failAt?.({ tree: frame.tree, nodeId: frame.node })) {
        log?.nodeCompleted({
          tree: frame.tree,
          nodeId: frame.node,
          displayName: node.displayName ?? node.nodeType,
          nodeType: node.nodeType,
          outcome: "false",
          authLevel: state.shared.authLevel,
        });
        log?.treeFailed(rootTree, state.shared.authLevel);
        return this.error(401, "Login failure");
      }
      // A node that queued callbacks has not completed and wrote nothing; it re-runs on resume.
      log?.nodeCompleted({
        tree: frame.tree,
        nodeId: frame.node,
        displayName: node.displayName ?? node.nodeType,
        nodeType: node.nodeType,
        outcome,
        authLevel: state.shared.authLevel,
        ...(result.audit === undefined ? {} : { audit: result.audit }),
      });
      const reply = this.advance(state, outcome);
      if (reply) return reply;
      submitted = [];
    }
    throw new EmulationFailure({
      kind: "protocol",
      message: "journey transition limit exceeded",
    });
  }
  /** Runs a script an OAuth2 exchange has: what its context's reader makes of it, or undefined when it threw. */
  private async oauthScript(id: string, { context, given, user, session, idToken }: OAuthScript): Promise<Document | undefined> {
    const script = this.config.script(id);
    if (!script) this.missing(`script configuration: ${id}`);
    const name = script.name ?? id;
    if (script.context !== undefined && script.context !== context && script.context !== `${context}_NEXT_GEN`)
      this.missing(`the ${context} plugin running a script whose context is ${script.context}`);
    if (script.evaluatorVersion !== "2.0")
      this.missing(`legacy ${context} script ${name}: only next-gen scripts (evaluatorVersion 2.0) run here, so migrate it`);
    if (script.language && script.language !== "JAVASCRIPT") this.missing(`script language: ${script.language}`);
    if (typeof script.script !== "string" || Buffer.from(script.script, "base64").toString("base64") !== script.script)
      this.missing("script base64 encoding");
    const response = await this.runner.eval(
      {
        engine: "am",
        hostCalls: true,
        timeoutMs: this.options.timeoutMs ?? 10000,
        source: Buffer.from(script.script, "base64").toString("utf8"),
        sourceName: name,
        configHarvest: context === "OIDC_CLAIMS" && !idToken ? "__rhinoLocalJourneyOidcUserinfo" : OAUTH_RUN[context].configHarvest,
        classAllowList: OAUTH_RUN[context].allowed(),
        ...journeyPreamble({
          shared: {}, transient: {}, callbacks: [], tree: "", inner: false, mustRun: false,
          identityResource: `managed/${this.config.realm}_user`,
          realm: `/${this.config.realm}`,
          scriptName: name,
          scriptId: id,
          ...(this.options.cookieName ? { cookieName: this.options.cookieName } : {}),
          libraries: this.libraries.libraries,
          unusableLibraries: this.libraries.unusable,
          esv: { ...this.esv },
          ...(this.options.esvUndeclared ? { esvUndeclared: this.options.esvUndeclared } : {}),
          oauth: { context, given, user, session: session !== undefined },
        }),
      },
      { onCall: this.evidence.bind((call) => (call.method === "session" ? Promise.resolve(this.sessionCall(session, call.args)) : this.host(call))) },
    );
    for (const entry of response.provenance ?? []) this.evidence.add(entry.kind, entry.behavior, entry.source);
    const fatal = responseFailure(response);
    if (fatal) throw new EmulationFailure(fatal);
    if (response.outcome === "compile_error") this.missing(`${context} script compilation failure`);
    for (const line of response.logs ?? [])
      if (!SCRIPT_LOG_LEVELS.includes(line.level)) this.missing(`script logger level: ${line.level}`);
    if (response.outcome !== "ok") {
      this.evidence.measured("a claims, access token or may-act script that throws is a 500 server_error, whatever it threw", OAUTH_SOURCE);
      return undefined;
    }
    if (typeof response.value !== "string") this.missing("OAuth2 script harvest serialization");
    const result = (JSON.parse(response.value) as { config?: Document | null }).config;
    if (!result) this.missing("OAuth2 script harvest serialization");
    return result;
  }
  /** The `session` binding of a script an OAuth2 exchange runs. */
  private sessionCall(session: LiveSession | undefined, [verb, name, value]: JsonValue[]): JsonValue {
    if (!session || typeof name !== "string") this.missing("session binding call");
    const { properties } = session;
    if (verb === "get") {
      if (Object.hasOwn(properties, name)) {
        this.evidence.measured("session.getProperty reads the journey's session properties as strings", OAUTH_SOURCE);
        return properties[name]!;
      }
      if (name === "successURL" || SYSTEM_SESSION_PROPERTIES.includes(name)) this.missing(`session.getProperty("${name}"): AM's own session property, whose value here is not known; a sessions fixture can hold it`);
      this.evidence.measured("session.getProperty of a property the session lacks is null", OAUTH_SOURCE);
      return null;
    }
    if (typeof value !== "string") this.missing("session binding call");
    if (name !== "AuthLevel" && SYSTEM_SESSION_PROPERTIES.includes(name)) this.missing(`session.setProperty("${name}", …) of a property AM owns`);
    this.evidence.measured("session.setProperty changes the session itself: later scripts and exchanges read it, AuthLevel included", OAUTH_SOURCE);
    setOwn(properties, name, value);
    return null;
  }
  private async scripted(
    config: NodeDocument,
    state: State,
    frame: Frame,
    submitted: CallbackEffect[],
    request: AuthenticateRequest,
    log?: RequestLog,
    synthetic?: ScriptDocument,
    custom?: { def: CustomNodeType; properties: Record<string, JsonValue> },
    /** A Configuration Provider node's script: receives what it left in `config`, null when AM refuses it. */
    provider?: (config: NodeDocument | null) => void,
  ): Promise<NodeResult> {
    const currentTree = this.tree(frame.tree),
      inner = state.frames.length > 1;
    for (const key of synthetic ? [] : provider ? ["scriptInputs"] : ["inputs", "outputs"]) {
      const selectors = config[key];
      if (
        selectors !== undefined &&
        (!Array.isArray(selectors) || selectors.length !== 1 || selectors[0] !== "*")
      )
        this.missing(`${provider ? "ConfigProviderNode" : "ScriptedDecisionNode"} ${key} filtering`);
    }
    const script =
      synthetic ??
      (typeof config.script === "string" ? this.config.script(config.script) : undefined);
    if (!script) this.missing(`script configuration: ${String(config.script)}`);
    // AIC stores SCRIPTED_DECISION_NODE as the other, and refuses a context it does not know (docs/api/04-scripts.md).
    if (provider && script.context !== undefined && !script.context.startsWith("CONFIG_PROVIDER_NODE"))
      this.missing(`a ConfigProviderNode running a script whose context is ${script.context}`);
    if (!synthetic && !provider && script.context !== undefined && !["AUTHENTICATION_TREE_DECISION_NODE", "SCRIPTED_DECISION_NODE"].includes(script.context))
      this.missing(`a ScriptedDecisionNode running a script whose context is ${script.context}`);
    if (script.evaluatorVersion !== "2.0")
      this.missing(`script evaluatorVersion: ${script.evaluatorVersion}`);
    if (script.language && script.language !== "JAVASCRIPT")
      this.missing(`script language: ${script.language}`);
    if (
      typeof script.script !== "string" ||
      Buffer.from(script.script, "base64").toString("base64") !== script.script
    )
      this.missing("script base64 encoding");
    this.evidence.assumed(
      "AM binding facsimiles reuse rhino-local's measured overlay; Java collection wrappers remain local approximations",
    );
    this.evidence.assumed(
      "nodeState transient-first whole-value shadowing generalizes measured objectAttributes behavior to other keys",
    );
    this.measured(
      "next-gen nodeState has no getShared/getTransient; callback-free boundaries retain transient state",
    );
    if (
      (state.javaMap && isDocument(state.shared.objectAttributes)) ||
      (frame.javaMap && isDocument(frame.transient.objectAttributes))
    )
      this.evidence.assumed(
        "objectAttributes written by a node or carried across a round trip is a Java map in later scripts; its printed form is measured, its get/put are inferred",
      );
    this.measured(
      "action withErrorMessage works in either call order; withLockoutMessage has no visible failure-message effect",
    );
    const response = await this.runner.eval(
      {
        engine: "am",
        hostCalls: true,
        timeoutMs: this.options.timeoutMs ?? 10000,
        source: Buffer.from(script.script, "base64").toString("utf8"),
        sourceName: script.name ?? config.script ?? "script",
        // A custom node's script runs unmodified in its own scope (java/CustomNodeScope.java).
        ...(custom
          ? {
              customProperties: JSON.stringify(custom.properties),
              customBlocked: customBlocked(),
              customOutcomes: [...custom.def.outcomes],
              ...(custom.def.errorOutcome === true ? { customErrorRoute: SCRIPT_ERROR_OUTCOME } : {}),
            }
          : {}),
        ...(provider ? { configHarvest: "__rhinoLocalJourneyConfigProvider" } : {}),
        classAllowList: provider ? configProviderClassAllowList() : decisionNodeClassAllowList(),
        ...journeyPreamble({
          shared: state.shared,
          transient: frame.transient,
          callbacks: submitted,
          tree: frame.tree,
          inner,
          mustRun: currentTree.mustRun === true,
          identityResource: currentTree.identityResource ?? `managed/${this.config.realm}_user`,
          realm: `/${this.config.realm}`,
          scriptName: script.name ?? config.script ?? "script",
          scriptId: config.script ?? "script",
          ...(state.existingSession ? { existingSession: state.existingSession } : {}),
          ...(this.options.cookieName
            ? {
                cookieName: this.options.cookieName,
                sessionCookie: {
                  name: this.options.cookieName,
                  value: request.cookies?.[this.options.cookieName] ?? "",
                },
              }
            : {}),
          ...(state.session?.properties ? { priorSessionProperties: state.session.properties } : {}),
          javaMaps: {
            shared: Boolean(state.javaMap),
            transient: Boolean(frame.javaMap),
          },
          libraries: this.libraries.libraries,
          unusableLibraries: this.libraries.unusable,
          esv: { ...this.esv },
          ...(this.options.esvUndeclared ? { esvUndeclared: this.options.esvUndeclared } : {}),
          ...(synthetic ? { customNode: true } : {}),
          ...(provider ? { configProvider: { resumed: submitted.length > 0 } } : {}),
          ...(request.headers ? { headers: { ...request.headers } } : {}),
          ...(request.cookies ? { cookies: { ...request.cookies } } : {}),
          parameters: Object.fromEntries(
            Object.entries(request.query).map(([key, value]) => [
              key,
              typeof value === "string" ? [value] : [...value],
            ]),
          ),
        }),
      },
      { onCall: this.evidence.bind((call) => this.host(call)) },
    );
    for (const entry of response.provenance ?? [])
      this.evidence.add(entry.kind, entry.behavior, entry.source);
    const fatal = responseFailure(response);
    if (fatal) throw new EmulationFailure(fatal);
    if (response.outcome === "compile_error") this.missing("journey script compilation failure");
    const scriptName = script.name ?? config.script ?? "script";
    for (const line of response.logs ?? [])
      if (!SCRIPT_LOG_LEVELS.includes(line.level))
        this.missing(`script logger level: ${line.level}`);
    log?.scriptLines(response.logs ?? [], String(config.script ?? "script"), scriptName);
    if (provider) {
      if (typeof response.value !== "string") this.missing("configuration provider harvest serialization");
      const result = JSON.parse(response.value) as Harvest;
      this.applyEffects(result, state, frame);
      provider(result.config?.returned === "config" ? result.config.config : null);
      return { outcome: null, callbacks: [] };
    }
    // A custom node's route is decided in the runner before it harvests (CustomNodeScope.route): a
    // throw carries a harvest only when its type routes it (Script Error), keeping what the script
    // wrote before the throw (doc 25).
    if (custom && response.outcome === "runtime_error" && typeof response.value === "string") {
      const result = JSON.parse(response.value) as Harvest;
      if (typeof result.customRoute !== "string") this.missing("custom node thrown harvest without a route");
      this.applyEffects(result, state, frame);
      return { outcome: result.customRoute, callbacks: [] };
    }
    if (response.outcome !== "ok") {
      if (inner && custom) this.missing("inner tree script exception");
      this.innerFailure(state);
      this.measured("thrown scripted decision error returns 401 Login failure");
      if (log)
        log.treeFailed(
          state.frames[0]?.tree ?? frame.tree,
          state.shared.authLevel,
          log.scriptThrew({
            scriptName,
            thrown: thrownText(response),
            line: response.error?.line ?? 1,
            column: Math.max(response.error?.column ?? 0, 0),
          }),
        );
      return { outcome: null, callbacks: [], abort: this.error(401, "Login failure") };
    }
    // The runner's bridge serializes the harvest in Java and fails it as an emulation failure.
    if (typeof response.value !== "string") this.missing("journey harvest serialization");
    const result = JSON.parse(response.value) as Harvest;
    if (custom) {
      // With a route the runner harvested; without one it serialized nothing, and nothing applies.
      if (typeof result.customRoute === "string") {
        this.applyEffects(result, state, frame);
        return { outcome: result.customRoute, callbacks: [] };
      }
      // An outcome the type does not list, with no error outcome: fails like a throw (assumed above).
      if (inner) this.missing("inner tree script exception");
      if (log)
        log.treeFailed(
          state.frames[0]?.tree ?? frame.tree,
          state.shared.authLevel,
          log.scriptThrew({ scriptName, thrown: "custom node outcome", line: 1, column: 0 }),
        );
      return { outcome: null, callbacks: [], abort: this.error(401, "Login failure") };
    }
    // AM fails the tree on an `auditEntryDetail` that is not a string or a map, and writes no node
    // record for it (measured 2026-11-25, docs/api/25-journey-runtime.md).
    if (result.auditEntryDetail?.invalid) {
      if (result.auditEntryDetail.invalid === "array")
        this.measured("an auditEntryDetail that is a top-level array fails the tree with 401");
      else
        this.evidence.assumed(
          "an auditEntryDetail that is neither a string, a map nor an array (a number, a boolean, a Java Map) fails the tree with 401 like the measured array; only the array was measured",
        );
      if (inner) this.missing("inner tree script exception");
      if (log)
        log.treeFailed(
          state.frames[0]?.tree ?? frame.tree,
          state.shared.authLevel,
          log.invalidAuditDetail(),
        );
      return { outcome: null, callbacks: [], abort: this.error(401, "Login failure") };
    }
    const queued = result.effects.callbacks.length > 0;
    if (result.assignedOutcome)
      this.measuredResponse(
        "a script that makes no goTo routes by its global outcome when that is a string (var, bare assignment or this.outcome; not const, a boolean, a number or a String object), and the Action it built is not used: its error message and session properties are dropped",
      );
    else {
      const sessionAbort = this.scriptSessionProperties(result.effects, state);
      if (sessionAbort) {
        if (inner) this.missing("inner tree script exception");
        return { outcome: null, callbacks: [], abort: sessionAbort };
      }
    }
    this.applyEffects(result, state, frame);
    if (result.errorMessage !== null && !result.assignedOutcome) {
      state.errorMessage = result.errorMessage;
      // A Page loses it instead (see page()).
      if (queued && this.waitingAt(state)?.join() === "ScriptedDecisionNode")
        this.measuredResponse(
          "withErrorMessage beside queued callbacks is not in the 200 that carries them, and is the message of a later 401 that sets no other",
        );
    }
    const text = Object.keys(result.responseText).length > 0;
    if (text)
      this.measuredResponse(
        "withHeader, withStage and withDescription are sent as top-level header, stage and description beside the callbacks queued on the same pass, whether or not goTo was called; without callbacks they go nowhere, they do not reach the next pass, and a Page ignores its child's",
      );
    return {
      outcome: result.effects.outcome,
      callbacks: result.effects.callbacks,
      ...(queued ? result.responseText : {}),
      ...(result.auditEntryDetail?.value === undefined
        ? {}
        : { audit: result.auditEntryDetail.value }),
    };
  }
  /** A script's state effects: shared and transient state, and which objectAttributes are Java maps. */
  private applyEffects(result: Harvest, state: State, frame: Frame): void {
    state.shared = result.effects.sharedState.final;
    frame.transient = result.effects.transientState.final;
    state.javaMap = result.effects.javaMapObjectAttributes.shared;
    frame.javaMap = result.effects.javaMapObjectAttributes.transient;
  }
  /**
   * What a script's `putSessionProperty` / `removeSessionProperty` leave on the session the
   * journey makes (docs/api/25-journey-runtime.md, Session properties from scripts, 2026-11-25).
   * Returns the abort when the script put a property AM owns.
   */
  private scriptSessionProperties(
    { sessionProperties: final, sessionWrites: written }: Harvest["effects"],
    state: State,
  ): Omit<AuthenticateResult, "provenance"> | undefined {
    const incoming = state.existingSession ?? {};
    const prior = state.session?.properties ?? {};
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(final)) {
      const repeated = Object.hasOwn(written, key);
      if (incoming[key] === value && prior[key] === undefined && !repeated) continue;
      if (prior[key] === value) {
        next[key] = value;
        continue;
      }
      if (SESSION_OWNED_MEASURED.includes(key)) {
        this.measured(
          "putSessionProperty of a property AM owns fails the journey with 401 Login failure",
        );
        return this.error(401, "Login failure");
      }
      if (SYSTEM_SESSION_PROPERTIES.includes(key))
        this.missing(`putSessionProperty of a property AM owns: ${key}`);
      next[key] = value;
    }
    for (const key of Object.keys(incoming))
      if (!Object.hasOwn(final, key) && prior[key] === undefined)
        this.missing("removeSessionProperty of a property on the incoming session");
    if (Object.keys(next).length || Object.keys(prior).length) {
      this.measured(
        "a script's putSessionProperty reaches the session the journey makes (values as strings, later writes win, removeSessionProperty drops an earlier node's property, kept across a callback round trip)",
      );
      state.session = { ...state.session, properties: next };
    }
    return undefined;
  }
  private async execute(
    type: string,
    id: string,
    config: NodeDocument,
    state: State,
    frame: Frame,
    submitted: CallbackEffect[],
    request: AuthenticateRequest,
    log?: RequestLog,
  ): Promise<NodeResult> {
    if (type === "ScriptedDecisionNode")
      return this.scripted(config, state, frame, submitted, request, log);
    if (type === "PageNode") return this.page(config, state, frame, submitted, request, log);
    if (type === "ConfigProviderNode" && (config.script !== undefined || !Object.hasOwn(this.declared, id)))
      return this.configProvider(id, config, state, frame, submitted, request, log);
    if (type.startsWith("designer-")) {
      const def = this.config.customNodeTypes[type];
      if (!def) this.missing(`custom node type: ${type}`);
      const resolved = resolveEsv(config, this.esv, (name) => this.missing(name));
      const built = customNodeProperties(def, resolved, (name) => this.missing(name));
      this.evidence.measured(
        "a custom node runs its type's script with the instance's properties bound; a throw, an outcome the type does not list or an unset outcome takes Script Error when the type has an error outcome; without one a throw fails the journey with 401 Login failure; a missing required property fails it with 401; an outputs list does not restrict its writes",
        "docs/api/25-journey-runtime.md (custom node types, 2026-11-25)",
      );
      this.evidence.assumed(
        "a custom node's unlisted or unset outcome without an error outcome fails the journey with 401 like a throw; unmeasured",
      );
      if ("abort" in built)
        return { outcome: null, callbacks: [], abort: this.error(401, "Login failure") };
      return this.scripted(
        { script: type },
        state,
        frame,
        submitted,
        request,
        log,
        {
          script: Buffer.from(def.script).toString("base64"),
          evaluatorVersion: "2.0",
          name: typeof def.displayName === "string" ? def.displayName : type,
        },
        { def, properties: built.properties },
      );
    }
    if (EMULATED.includes(type)) {
      // A declared outcome stands in for the whole node, its configuration included.
      const stand = STANDABLE.includes(type) && Object.hasOwn(this.declared, id);
      const resolved = stand ? config : resolveEsv(config, this.esv, (name) => this.missing(name));
      const before = [state.shared.objectAttributes, frame.transient.objectAttributes];
      const result = await this.nodes.run(
        type,
        resolved,
        state.shared,
        frame.transient,
        submitted,
        this.tree(frame.tree).identityResource ?? `managed/${this.config.realm}_user`,
        id,
        request.cookies,
        acceptsLanguage(request),
        visits(state, id),
      );
      if (result.session) state.session = mergeSession(state.session, result.session);
      if (result.declared) this.declaredState(state, frame, id);
      wroteObjectAttributes(state, frame, before);
      return result;
    }
    if (!Object.hasOwn(this.declared, id)) this.missing(`node type: ${type}`, `; declare what ${id} does in JourneyOptions.declaredOutcomes`);
    const { outcome } = this.visit(id, visits(state, id));
    this.evidence.assumed(`declared by test: ${frame.tree}/${id} -> ${outcome}`);
    const before = [state.shared.objectAttributes, frame.transient.objectAttributes];
    this.declaredState(state, frame, id);
    wroteObjectAttributes(state, frame, before);
    return { outcome, callbacks: [] };
  }
  /**
   * A Configuration Provider: its script builds, at runtime, the configuration of the node type it
   * names, on every request that reaches it. A declared outcome stands in for the wrapped node only.
   */
  private async configProvider(
    id: string,
    config: NodeDocument,
    state: State,
    frame: Frame,
    submitted: CallbackEffect[],
    request: AuthenticateRequest,
    log?: RequestLog,
  ): Promise<NodeResult> {
    const type = config.nodeType;
    if (typeof type !== "string") this.missing("ConfigProviderNode nodeType configuration");
    if (typeof config.script !== "string") this.missing("ConfigProviderNode script configuration");
    let built: NodeDocument | null = null;
    await this.scripted(config, state, frame, submitted, request, log, undefined, undefined, (made) => {
      built = made;
    });
    this.evidence.measured(
      `a ConfigProviderNode runs its script on every request that reaches it and then the node it wraps, with the script's config; a throw, a config that is not a map and a required value missing or unreadable take ${CONFIGURATION_FAILED}, and what the script wrote to state stays`,
      CONFIG_PROVIDER_SOURCE,
    );
    const wrapped = built === null ? null : wrappedConfig(type, built, (name) => this.missing(name));
    if (wrapped === null) return { outcome: CONFIGURATION_FAILED, callbacks: [] };
    const declared = Object.hasOwn(this.declared, id);
    if (!declared) {
      if (type === "ChoiceCollectorNode") {
        this.evidence.measured("a ConfigProviderNode wrapping a ChoiceCollectorNode, whose choices AM does not list as outcomes, fails the login", CONFIG_PROVIDER_SOURCE);
        return { outcome: null, callbacks: [], abort: this.error(401, "Login failure") };
      }
      if (!EMULATED.includes(type) || WRAPPED_REFUSED.includes(type))
        this.missing(`node type wrapped by a ConfigProviderNode: ${type}`, `; declare what ${id} does in JourneyOptions.declaredOutcomes`);
      if (!WRAPPED_MEASURED.includes(type))
        this.evidence.assumed(`a ConfigProviderNode wrapping ${type} runs it as that node with the script's config; which of its values are required was not measured`);
    }
    return this.execute(declared ? "declared by test" : type, id, wrapped, state, frame, submitted, request, log);
  }
  /** What is declared for a node this journey has already been to `visits` times. */
  private visit(id: string, visits = 0): DeclaredOutcome {
    const declared = this.declared[id]!;
    if (!Array.isArray(declared)) return declared as DeclaredOutcome;
    const visit = (declared as DeclaredOutcome[])[visits];
    if (!visit) this.missing(`declared outcome for visit ${visits + 1} to ${id}`, `; JourneyOptions.declaredOutcomes lists ${declared.length}`);
    return visit;
  }
  /** Puts the state a declared node is said to have left. The values are copies: later nodes write to them. */
  private declaredState(state: State, frame: Frame, id: string): void {
    const before = visits(state, id);
    const { shared, transient } = this.visit(id, before);
    setOwn((state.declaredVisits ??= {}), id, before + 1);
    for (const [bucket, values] of [[state.shared, shared], [frame.transient, transient]] as const)
      for (const [key, value] of Object.entries(values ?? {})) setOwn(bucket, key, structuredClone(value));
    // Written by a node even when an equal object was already there.
    if (shared && Object.hasOwn(shared, "objectAttributes")) state.javaMap = isDocument(shared.objectAttributes);
    if (transient && Object.hasOwn(transient, "objectAttributes")) frame.javaMap = isDocument(transient.objectAttributes);
  }
  /**
   * A Page's localized `pageHeader` / `pageDescription` map as the wire string (doc 25, 2026-11-25): the
   * `en` entry, else the only entry, an empty string meaning none. Which of several locales an
   * Accept-Language request picks is unmeasured.
   */
  private pageText(
    config: NodeDocument,
    field: "pageHeader" | "pageDescription",
    wire: "header" | "description",
    request: AuthenticateRequest,
  ): { header?: string; description?: string } {
    const map = config[field];
    if (map === undefined) return {};
    if (!isDocument(map)) this.missing(`PageNode ${field} shape`);
    const value = localizedText(
      map,
      `PageNode ${field}`,
      (name) => this.missing(name),
      acceptsLanguage(request),
    );
    if (value === undefined) return {};
    this.measured(
      "a PageNode sends pageHeader and pageDescription as header and description beside its callbacks: the en entry, else a sole entry, omitted when empty; a re-sent page repeats them",
    );
    return value === "" ? {} : { [wire]: value };
  }
  /** A Page's `stage` string as the top-level `stage`; empty or absent sends none (doc 25, 2026-11-25). */
  private pageStage(config: NodeDocument): { stage?: string } {
    const stage = config.stage;
    if (stage === undefined || stage === "") return {};
    if (typeof stage !== "string") this.missing("PageNode stage shape");
    this.measured("a PageNode sends its non-empty stage as a top-level stage beside callbacks");
    return { stage };
  }
  private async page(
    config: NodeDocument,
    state: State,
    frame: Frame,
    submitted: CallbackEffect[],
    request: AuthenticateRequest,
    log?: RequestLog,
  ): Promise<NodeResult> {
    // A Page in an inner tree is the same machinery: this tree's own properties, no outer page's
    // (doc 25, "A Page inside an inner tree", 2026-11-25).
    const texts = {
      ...this.pageText(config, "pageHeader", "header", request),
      ...this.pageText(config, "pageDescription", "description", request),
      ...this.pageStage(config),
    };
    if (!Array.isArray(config.nodes) || !config.nodes.length)
      this.missing("PageNode child configuration");
    const previous = state.page;
    delete state.page;
    if (!previous && submitted.length) this.missing("PageNode callbacks without authId");
    const validating = config.nodes.filter((child) => {
      const input = isDocument(child) && child.nodeType === "ValidatedUsernameNode" && this.config.node("ValidatedUsernameNode", String(child._id))?.validateInput;
      return input && resolveEsv({ input }, this.esv, (name) => this.missing(name)).input === true;
    });
    if (validating.length > 1) this.missing("a PageNode with more than one ValidatedUsernameNode that validates");
    const counts: number[] = [],
      collected: CallbackEffect[] = [];
    let offset = 0,
      outcome: string | null = null,
      scriptRan = false,
      rejected = false;
    for (const [index, child] of config.nodes.entries()) {
      if (!isDocument(child) || typeof child._id !== "string" || typeof child.nodeType !== "string")
        this.missing("PageNode child reference");
      if (child.nodeType === "PageNode") this.missing("nested PageNode");
      // Doc 25 measured collectors and scripted decisions only; any other child is unmeasured.
      if (!PAGE_CHILDREN.includes(child.nodeType))
        this.missing(`PageNode child type: ${child.nodeType}`);
      const childConfig = this.config.node(child.nodeType, child._id);
      if (!childConfig) this.missing(`PageNode child configuration: ${child._id}`);
      // A declared outcome sends no callback, and AM's page would send this child's beside its siblings'.
      if (STANDABLE.includes(child.nodeType) && Object.hasOwn(this.declared, child._id))
        this.missing(`${child.nodeType} with a declared outcome as a PageNode child`, "; leave it out of JourneyOptions.declaredOutcomes");
      const count = previous?.counts[index] ?? 0;
      const own = previous ? submitted.slice(offset, offset + count) : [];
      offset += count;
      // Doc 25 (discovery rows): every scripted child runs for real when the page
      // is first reached, callback-free or not, and again on submission.
      if (previous && child.nodeType === "ScriptedDecisionNode") {
        // A sibling already rejected this submission: whether AM still runs a
        // later script, and so commits its effects, is unmeasured.
        if (rejected)
          this.missing("PageNode scripted child after a rejected sibling on submission");
        scriptRan = true;
      }
      const message = state.errorMessage;
      const result = await this.execute(
        child.nodeType,
        child._id,
        childConfig,
        state,
        frame,
        own,
        request,
        log,
      );
      if (result.abort) {
        if (!previous)
          this.measured("a throw in a Page child's discovery run fails the first POST with 401");
        return result;
      }
      if (previous && own[0]?.type === "ValidatedCreatePasswordCallback") {
        // Its input comes back false on a lone node here, which a page's client would send on as a real answer.
        if (own[0].validateOnly === true) this.missing("a validate-only ValidatedPasswordNode answer in a PageNode");
        this.evidence.assumed("a ValidatedPasswordNode that validates is judged in a Page as it is alone; only a short password beside a refused username was measured there");
      }
      if (state.errorMessage !== message && result.callbacks.length) {
        if (previous) this.missing("action.withErrorMessage in a re-sent PageNode child");
        this.measuredResponse(
          "a Page child's withErrorMessage beside its own callbacks at discovery is lost: a later 401 does not carry it",
        );
        state.errorMessage = message;
      } else if (!previous && state.errorMessage !== message)
        this.missing("action.withErrorMessage in a PageNode discovery run");
      if (previous && result.callbacks.length) rejected = true;
      if (result.audit !== undefined)
        this.evidence.assumed(
          "a Page child's auditEntryDetail is dropped (no node record for the child); assignment inside a Page child is unmeasured",
        );
      if (result.callbacks.some((callback) => callback.type === "RedirectCallback"))
        this.missing("RedirectCallback from a PageNode child");
      counts.push(result.callbacks.length);
      collected.push(...result.callbacks);
      outcome = result.outcome;
    }
    this.measured(
      "PageNode children run in order with only their own callbacks; last child supplies the outcome",
    );
    if (!previous) {
      if (!collected.length) {
        // Doc 25 (2026-11-25): a page whose children queue no callbacks runs each child once and leaves
        // by the last child's outcome, with nothing sent to the client. No outcome is the 401 it is
        // anywhere else (2026-12-24).
        this.measured(
          "a PageNode whose children queue no callbacks runs them once and passes through by the last child's outcome",
        );
        return { outcome, callbacks: [] };
      }
      state.page = { counts, effects: structuredClone(collected) };
      const display = lonePageChild(config.nodes);
      if (config.nodes.length === 1 && isDocument(config.nodes[0]) && config.nodes[0].nodeType === "DeviceProfileCollectorNode")
        this.evidence.assumed("a Page whose only child is a DeviceProfileCollectorNode records it in pageNodeCallbacks");
      const children = counts.flatMap((count, index) => Array<number>(count).fill(index));
      if (
        config.nodes.some((child) => isDocument(child) && child.nodeType === "ScriptedDecisionNode")
      )
        this.measured(
          "PageNode discovery runs every scripted child once, with real effects and retained state, and ignores its goTo; submission runs it again",
        );
      return {
        outcome: null,
        callbacks: collected,
        ...texts,
        ...(display ? {} : { pageChildren: children }),
      };
    }
    if (collected.length) {
      // Doc 25 measured a re-send only for collectors; what a script's effects do
      // across a re-sent page is unmeasured.
      if (scriptRan) this.missing("PageNode re-sent after a scripted child ran on submission");
      // A rejected collector re-sends the entire page. Doc 25 (out-coll page
      // step 2): a StringAttributeInputCallback echoes its submitted value; a
      // PasswordCallback goes out as first sent, prompt only, never the value.
      const retry: CallbackEffect[] = [],
        children: number[] = [];
      let start = 0,
        firstShape = false,
        echoed = false;
      const rejecting = new Set<string>();
      for (const [index, count] of previous.counts.entries()) {
        const sent = previous.effects.slice(start, start + count);
        const answered = submitted.slice(start, start + count);
        if (counts[index]) {
          if (counts[index] !== count)
            this.missing("PageNode callback count changes on resubmission");
          const again = collected.splice(0, count);
          retry.push(...again);
          const child = config.nodes[index];
          const type = isDocument(child) ? String(child.nodeType) : "unknown";
          const failedPolicy = again.some((cb) => Array.isArray(cb.failedPolicies) && cb.failedPolicies.length > 0);
          rejecting.add(type === "AttributeCollectorNode" && failedPolicy ? ATTRIBUTE_POLICY_FAILURE : type);
        } else if (
          answered.every(
            (cb) => cb.type === "StringAttributeInputCallback" || cb.type === "NameCallback",
          )
        ) {
          retry.push(...answered.map((cb) => ({ ...cb })));
          echoed = true;
        } else if (answered.length === 1 && answered[0]!.type === "ValidatedCreateUsernameCallback") {
          // Measured beside a blank password: the accepted answer comes back with nothing failed.
          retry.push({ ...structuredClone(sent[0]!), value: answered[0]!.value! });
          echoed = true;
        } else {
          if (sent.some((cb) => cb.type !== "PasswordCallback")) firstShape = true;
          retry.push(...structuredClone(sent));
        }
        children.push(...Array<number>(count).fill(index));
        start += count;
      }
      if (firstShape)
        this.evidence.assumed(
          "a re-sent Page repeats an accepted sibling's callbacks as first sent; measured for PasswordCallback only",
        );
      state.page = previous;
      // Doc 25's inner-page probe re-sent only a page with a header and description; every page it
      // gave a stage was answered first time.
      if (texts.stage !== undefined)
        this.evidence.assumed(
          "a re-sent page repeats its stage, as it does its header and description; the stage's repetition is unmeasured",
        );
      // A re-sent lone child (a one-time password collector after an empty answer): doc 25's table
      // measured the re-send itself, but the probe stopped at the first answer, so what the shared
      // map holds after it is assumed to keep the first send's rule.
      if (lonePageChild(config.nodes)) {
        if (config.nodes.some((c) => isDocument(c) && c.nodeType === "OneTimePasswordCollectorDecisionNode"))
        {
          const otp = PAGE_RETRY_EVIDENCE.OneTimePasswordCollectorDecisionNode!;
          this.evidence.measured(otp.behavior, otp.source);
        }
        this.evidence.assumed(
          "a Page whose only child is re-sent leaves no pageNodeCallbacks, as on its first send; the map after a re-send is unmeasured",
        );
        return { outcome: null, callbacks: retry, ...texts };
      }
      // Each rejecting child's own measurement, never another node's wire shape.
      for (const type of rejecting) {
        const tag = PAGE_RETRY_EVIDENCE[type];
        if (tag) this.evidence.measured(tag.behavior, tag.source);
        else if (type === ATTRIBUTE_POLICY_FAILURE)
          this.evidence.assumed(
            "a Page re-sent for an attribute that failed a policy keeps its siblings as for a blank required attribute; the policy failure's re-send (every answer kept, the failed policy named) was measured on a lone Attribute Collector only",
          );
        else
          this.evidence.assumed(
            `a Page re-sent for a rejected ${type} child; a page re-send is measured for the username, validated username, password and attribute collectors, terms and one-time password children only`,
          );
      }
      // Doc 25 measured a rejected page's echoed NameCallback beside a rejected attribute, a blank
      // password and a declined terms child; with any other rejecting child but a validated username the echo is carried over, not measured.
      if (echoed && [...rejecting].some((type) => !ECHO_MEASURED_WITH.has(type)))
        this.evidence.assumed(
          "a re-sent Page echoes an accepted sibling's submitted values; measured beside a rejected attribute or validated username, a blank password or a declined terms child only",
        );
      return { outcome: null, callbacks: retry, ...texts, pageChildren: children };
    }
    return { outcome, callbacks: [] };
  }
  /**
   * Numbers the callbacks a response sends and, for a Page, records which child sent each in
   * shared `pageNodeCallbacks`, a map of callback `_id` to child index that accumulates across
   * every visit and re-send (doc 25, "Callback `_id` and `pageNodeCallbacks`", 2026-11-25).
   */
  private numberCallbacks(
    state: State,
    callbacks: WireCallback[],
    pageChildren: number[] | undefined,
  ): void {
    const first = state.nextCallbackId ?? 0;
    for (const [index, callback] of callbacks.entries()) callback._id = first + index;
    state.nextCallbackId = first + callbacks.length;
    this.measured(
      "every callback a journey sends carries a top-level numeric _id counting up across the whole journey (an uncommitted run: the committed probe's callback view drops _id)",
    );
    if (!pageChildren) return;
    if (pageChildren.length !== callbacks.length) throw new Error("page callback invariant");
    const existing = Object.hasOwn(state.shared, "pageNodeCallbacks")
      ? state.shared.pageNodeCallbacks
      : {};
    if (!isDocument(existing)) this.missing("pageNodeCallbacks that is not a map");
    const map: Document = { ...existing };
    for (const [index, child] of pageChildren.entries()) map[String(first + index)] = child;
    state.shared.pageNodeCallbacks = map;
    this.measured(
      "shared pageNodeCallbacks maps each page callback's _id to the index of the child that sent it, accumulating over every visit and re-send",
    );
  }
  private outcomes(type: string, config: NodeDocument): readonly string[] | undefined {
    return listOutcomes(this.config, type, config, (name) => this.missing(name));
  }
  private advance(
    state: State,
    outcome: string,
  ): Omit<AuthenticateResult, "provenance"> | undefined {
    const frame = state.frames.at(-1);
    if (!frame) throw new Error("journey advance frame invariant");
    const node = this.tree(frame.tree).nodes[frame.node];
    if (!node) throw new Error("journey advance node invariant");
    if (!Object.hasOwn(node.connections, outcome)) {
      this.measured("declared but unwired node outcome returns empty 500");
      return this.empty();
    }
    if (state.errorMessage !== null)
      this.evidence.assumed("action error message persists across node and callback boundaries");
    frame.node = node.connections[outcome] ?? "";
    return undefined;
  }
  private checkHostValue(value: JsonValue): void {
    try {
      JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0)))
          this.missing("AM host non-finite or negative-zero result");
        if (["undefined", "function", "symbol", "bigint"].includes(typeof item))
          this.missing("AM host non-JSON result");
        return item;
      });
    } catch (error) {
      if (emulationFailure(error)) throw error;
      throw new EmulationFailure({
        kind: "protocol",
        message: "AM host result is not JSON serializable",
      });
    }
  }

  /** `idRepository.getIdentity` reads and stores the user's record, without IDM. */
  private async identityCall([verb, id, changes]: JsonValue[]): Promise<JsonValue> {
    const users = `managed/${this.config.realm}_user`;
    if (typeof id !== "string") this.missing("idRepository identity id");
    if (verb === "read") {
      this.evidence.measured("idRepository.getIdentity finds a user by _id only, and reads the record as it now stands", IDENTITY_SOURCE);
      return this.idm.readIdentity(users, id);
    }
    if (!isDocument(changes)) this.missing("idRepository store changes");
    this.evidence.measured("an identity's store() writes the IDM record's properties at once and moves its _rev", IDENTITY_SOURCE);
    this.evidence.assumed("an identity's store() runs no IDM policy, hook or sync mapping: AM writes the directory entry itself");
    await this.idm.storeIdentity(users, id, changes);
    return null;
  }

  private async host(call: HostCall): Promise<JsonValue> {
    if (call.method === "identity") return this.identityCall(call.args);
    if (call.method !== "http") {
      try {
        // Script host calls arrive from the runner, outside the request's context.
        const result = await this.idm.withIds(this.options.idmIds, () => this.idm.onCall(call, true));
        this.checkHostValue(result);
        return result;
      } catch (error) {
        if (error instanceof HostCallError)
          this.evidence.assumed(
            "AM openidm errors use a JavaException-named JS adapter with string code and JSON detail",
          );
        throw error;
      }
    }
    const [url, options, wire] = call.args;
    if (
      typeof url !== "string" ||
      !isDocument(options) ||
      !isDocument(wire) ||
      !Array.isArray(wire.assumed) ||
      wire.assumed.some((reason) => typeof reason !== "string") ||
      !(wire.body === undefined || typeof wire.body === "string")
    )
      this.missing("httpClient request shape");
    if (!this.options.http) this.missing(`unmocked httpClient.send: ${url}`);
    this.evidence.assumed(
      "httpClient response is supplied by the test mock; get/json/text wrappers reuse AM binding shapes",
    );
    // Java names each way this request leaves the measured shape; only a request inside it
    // (an object body sent as application/json, strings in the classes doc 12 §4 sampled) gets
    // the measured label.
    if (wire.assumed.length === 0)
      this.evidence.measured(
        'httpClient body text: an object body sent as Content-Type: application/json renders JS numbers as Java doubles (1 is 1.0) and undefined as null, and escapes strings and keys as measured (in printable ASCII only " and \\; other BMP raw; \\n, \\t short; other controls, astral and lone high surrogates as upper-case \\u escapes); no body key is empty',
        HTTP_BODY_SOURCE,
      );
    for (const reason of wire.assumed as string[]) this.evidence.assumed(reason);
    let response: Awaited<ReturnType<HttpMock>>;
    try {
      response = await this.options.http(url, options, {
        bodyText: wire.body ?? "",
        ...(typeof wire.contentType === "string" ? { contentType: wire.contentType } : {}),
      });
    } catch (error) {
      throw new EmulationFailure(
        emulationFailure(error) ?? {
          kind: "internal",
          message: `journey HTTP mock failed: ${String(error)}`,
        },
      );
    }
    if (response && "failure" in response) {
      const { failure } = response;
      const host = new URL(url).hostname;
      const tail =
        failure.kind === "refused"
          ? "java.net.ConnectException: Connection refused (connect failed)"
          : failure.kind === "unknown-host"
            ? `java.net.UnknownHostException: ${host}: Name or service not known`
            : failure.kind === "connect-timeout" &&
                typeof failure.address === "string" &&
                Number.isInteger(failure.port)
              ? `java.net.ConnectException: Timeout connecting to [/${failure.address}:${failure.port}]`
              : undefined;
      if (tail === undefined) this.missing(`httpClient mock failure: ${url}`);
      const result = { failure: tail };
      this.checkHostValue(result);
      return result;
    }
    if (
      !response ||
      !Number.isInteger(response.status) ||
      response.status < 100 ||
      response.status > 599
    )
      this.missing(`httpClient mock response: ${url}`);
    const result = {
      status: response.status,
      body: response.body ?? null,
      headers: response.headers ?? {},
    };
    this.checkHostValue(result);
    return result;
  }
}

/** What the runner's bridge harvests after a journey script (java/AmHostBridge.java, harvest). */
type Harvest = {
  effects: {
    sharedState: { final: Document };
    transientState: { final: Document };
    sessionProperties: Record<string, string>;
    /** Keys `putSessionProperty` wrote on this pass, an unchanged value included. */
    sessionWrites: Record<string, true>;
    callbacks: CallbackEffect[];
    outcome: string | null;
    javaMapObjectAttributes: { shared: boolean; transient: boolean };
  };
  errorMessage: string | null;
  /** The outcome is the script's global `outcome`, not a `goTo`. */
  assignedOutcome: boolean;
  /** What withHeader / withStage / withDescription left. */
  responseText: { header?: string; stage?: string; description?: string };
  auditEntryDetail?: { value?: JsonValue; invalid?: "array" | "other" };
  /** A custom node's route as the runner decided it (CustomNodeScope.route); null for none. */
  customRoute?: string | null;
  /** What a Configuration Provider's script left in `config`; null after a throw. */
  config?: { returned: "config"; config: NodeDocument } | { returned: "none" } | null;
};
/**
 * Rhino's own text for a throw, `<thrown value> (<script>#<line>)`: the tenant's ScriptException
 * message carries exactly that (`Error: boom (name#1)`; a thrown string reads `str (name#1)`).
 */
function thrownText(response: { error: { message: string | null } | null }): string {
  return response.error?.message ?? "unknown error";
}
