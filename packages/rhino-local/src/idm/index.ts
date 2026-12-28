/** The IDM emulator, exported as `./experimental/idm`: its contract can change in any release. */
export { IdmConfig, type JsonStorage, type StorageKind, type SyncMapping } from "./config.ts";
export { readExportedIdm } from "./exported.ts";
export { IdmEmulator } from "./emulator.ts";
export { RUNTIME_SCRIPT_FAULT, RUNTIME_SCRIPT_PATH_FAULT, RUNTIME_SCRIPT_PROVIDER_FAULT, RuntimeScripts, type RuntimeScriptProvider } from "./runtime-scripts.ts";
export type { DeclaredSync, SyncEvent, SyncOutcome, SyncRun } from "./sync.ts";
export { Evidence } from "./provenance.ts";
export type { EndUser } from "./access.ts";
export type { AccessRule, ConfigInput, InternalRole, Document, EndpointConfig, Hook, ManagedConfig, ManagedType,
  PolicyEvaluator, PropertyConfig, Provenance, RestRequest, RestResult, Script } from "./types.ts";
