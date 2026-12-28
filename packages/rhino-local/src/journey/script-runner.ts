/** Runs a next-gen script, of a journey or of an OAuth2 exchange, with what every such script is given. */
import { EmulationFailure, responseFailure } from "../emulation.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { JobRequest, JobResponse } from "../protocol.ts";
import type { EvalOptions, RhinoRunner } from "../runner.ts";
import type { JourneyConfig } from "./config.ts";
import { SCRIPT_LOG_LEVELS } from "./emit.ts";
import { journeyPreamble, libraryBodies, type ScriptState } from "./script.ts";
import type { ScriptDocument } from "./types.ts";

export type ScriptRunnerOptions = {
  config: JourneyConfig;
  runner: RhinoRunner;
  evidence: Evidence;
  missing: (name: string) => never;
  esv: Readonly<Record<string, string | null>>;
  settings: { readonly timeoutMs?: number; readonly cookieName?: string; readonly esvUndeclared?: "error" | "absent" };
};
/** What this class gives every script, whoever runs it. */
type Common = "realm" | "scriptName" | "scriptId" | "cookieName" | "libraries" | "unusableLibraries" | "esv" | "esvUndeclared";
export type ScriptRun = {
  id: string;
  name: string;
  /** From `source`. */
  source: string;
  state: Omit<ScriptState, Common>;
  job: Omit<JobRequest, "engine" | "hostCalls" | "timeoutMs" | "source" | "sourceName" | "preamble">;
  onCall: NonNullable<EvalOptions["onCall"]>;
  /** The fault of a script that does not compile. */
  uncompiled: string;
};
export class ScriptRunner {
  private readonly runner: RhinoRunner;
  private readonly evidence: Evidence;
  private readonly missing: (name: string) => never;
  private readonly settings: ScriptRunnerOptions["settings"];
  private readonly realm: string;
  /** LIBRARY scripts by name: `require(name)` resolves a library by its script name. */
  private readonly libraries: ReturnType<typeof libraryBodies>;
  private readonly esv: Readonly<Record<string, string | null>>;
  constructor({ config, runner, evidence, missing, esv, settings }: ScriptRunnerOptions) {
    this.runner = runner;
    this.evidence = evidence;
    this.missing = missing;
    this.settings = settings;
    this.realm = config.realm;
    this.libraries = libraryBodies(config);
    this.esv = esv;
  }

  /** The text of a script; a fault when its language or its encoding is not the one AM exports. */
  source(script: ScriptDocument): string {
    if (script.language && script.language !== "JAVASCRIPT") this.missing(`script language: ${script.language}`);
    if (typeof script.script !== "string") this.missing("script base64 encoding");
    const bytes = Buffer.from(script.script, "base64");
    if (bytes.toString("base64") !== script.script) this.missing("script base64 encoding");
    return bytes.toString("utf8");
  }

  /** The response of a script that compiled; whether it threw is the caller's to judge. */
  async run({ id, name, source, state, job, onCall, uncompiled }: ScriptRun): Promise<JobResponse> {
    const { timeoutMs = 10000, cookieName, esvUndeclared } = this.settings;
    const response = await this.runner.eval(
      {
        engine: "am",
        hostCalls: true,
        timeoutMs,
        source,
        sourceName: name,
        ...job,
        ...journeyPreamble({
          ...state,
          realm: `/${this.realm}`,
          scriptName: name,
          scriptId: id,
          ...(cookieName ? { cookieName } : {}),
          libraries: this.libraries.libraries,
          unusableLibraries: this.libraries.unusable,
          esv: { ...this.esv },
          ...(esvUndeclared ? { esvUndeclared } : {}),
        }),
      },
      { onCall: this.evidence.bind(onCall) },
    );
    for (const entry of response.provenance ?? []) this.evidence.add(entry.kind, entry.behavior, entry.source);
    const fatal = responseFailure(response);
    if (fatal) throw new EmulationFailure(fatal);
    if (response.outcome === "compile_error") this.missing(uncompiled);
    for (const line of response.logs ?? [])
      if (!SCRIPT_LOG_LEVELS.includes(line.level)) this.missing(`script logger level: ${line.level}`);
    return response;
  }
}
