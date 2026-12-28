/** Runs the scripts an OAuth2 exchange has: claims, access token modification and may-act. */
import { accessTokenClassAllowList, mayActClassAllowList, oidcClaimsClassAllowList } from "../bindings/allowlist.ts";
import { EmulationFailure, responseFailure } from "../emulation.ts";
import { setOwn } from "../idm/document.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { Document } from "../idm/types.ts";
import type { JsonValue } from "../protocol.ts";
import type { RhinoRunner } from "../runner.ts";
import type { JourneyConfig } from "./config.ts";
import { SCRIPT_LOG_LEVELS } from "./emit.ts";
import type { HostCalls } from "./host-calls.ts";
import { OAUTH_SOURCE, type LiveSession, type OAuthScript } from "./oauth.ts";
import { journeyPreamble, type libraryBodies } from "./script.ts";
import { SYSTEM_SESSION_PROPERTIES } from "./shared.ts";

/** How each context's script runs: what reads its result, and the classes it may name. */
const OAUTH_RUN = {
  OIDC_CLAIMS: { configHarvest: "__rhinoLocalJourneyOidcToken", allowed: oidcClaimsClassAllowList },
  OAUTH2_ACCESS_TOKEN_MODIFICATION: { configHarvest: "__rhinoLocalJourneyAccessToken", allowed: accessTokenClassAllowList },
  OAUTH2_MAY_ACT: { configHarvest: "__rhinoLocalJourneyMayAct", allowed: mayActClassAllowList },
} as const;

export type OAuthScriptsOptions = {
  config: JourneyConfig;
  runner: RhinoRunner;
  evidence: Evidence;
  missing: (name: string) => never;
  calls: HostCalls;
  libraries: ReturnType<typeof libraryBodies>;
  esv: Readonly<Record<string, string | null>>;
  settings: { readonly timeoutMs?: number; readonly cookieName?: string; readonly esvUndeclared?: "error" | "absent" };
};
export class OAuthScripts {
  private readonly config: JourneyConfig;
  private readonly runner: RhinoRunner;
  private readonly evidence: Evidence;
  private readonly missing: (name: string) => never;
  private readonly calls: HostCalls;
  private readonly libraries: ReturnType<typeof libraryBodies>;
  private readonly esv: Readonly<Record<string, string | null>>;
  private readonly settings: OAuthScriptsOptions["settings"];
  constructor({ config, runner, evidence, missing, calls, libraries, esv, settings }: OAuthScriptsOptions) {
    this.config = config;
    this.runner = runner;
    this.evidence = evidence;
    this.missing = missing;
    this.calls = calls;
    this.libraries = libraries;
    this.esv = esv;
    this.settings = settings;
  }

  /** Runs a script an OAuth2 exchange has: what its context's reader makes of it, or undefined when it threw. */
  async run(id: string, { context, given, user, session, idToken }: OAuthScript): Promise<Document | undefined> {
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
        timeoutMs: this.settings.timeoutMs ?? 10000,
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
          ...(this.settings.cookieName ? { cookieName: this.settings.cookieName } : {}),
          libraries: this.libraries.libraries,
          unusableLibraries: this.libraries.unusable,
          esv: { ...this.esv },
          ...(this.settings.esvUndeclared ? { esvUndeclared: this.settings.esvUndeclared } : {}),
          oauth: { context, given, user, session: session !== undefined },
        }),
      },
      { onCall: this.evidence.bind((call) => (call.method === "session" ? Promise.resolve(this.sessionCall(session, call.args)) : this.calls.answer(call))) },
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
}
