/** Reads the journeys of a pulled configuration checkout into the shape `JourneyConfig` takes. */
import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { directories, jsonFiles, once, readObject, scriptFile, sourceUnder, text } from "../files.ts";
import { REALM_NAME } from "./config.ts";
import type { CustomNodeType } from "./extra-nodes.ts";
import type { JourneyConfigInput, NodeDocument, ScriptDocument, TreeDocument } from "./types.ts";

/**
 * Read one realm's journeys, their nodes and every script from `root`, the directory that holds
 * `realms/`:
 *
 * - `realms/<realm>/journeys/<tree>/<tree>.json`, with one file per node anywhere under its `nodes/`
 *   (a Page node's children sit in a directory named after the page);
 * - `realms/<realm>/scripts/scripts-config/<id>.json`, each naming its source under `scripts/`;
 * - `custom-nodes/nodes/<name>/<name>.json`, for journeys that use Node Designer types;
 * - `realms/<realm>/realm-config/agents/OAuth2Client/<id>.json` and `realms/<realm>/services/oauth-oidc.json`,
 *   for exchanging a journey's session for tokens. An export holds no client secret: pass those in `oauthSecrets`.
 */
export function readExportedJourneys(root: string, realm = "alpha"): JourneyConfigInput {
  if (!REALM_NAME.test(realm)) throw new Error(`rhino-local: ${JSON.stringify(realm)} is not a realm name`);
  const base = join(root, "realms", realm);
  const trees: Record<string, TreeDocument> = {};
  const nodes: Record<string, Record<string, NodeDocument>> = {};
  for (const name of directories(join(base, "journeys"), true)) {
    const path = join(base, "journeys", name, `${name}.json`);
    const tree = readObject(path);
    once(trees, text(tree, "_id", path), tree as TreeDocument, path);
    for (const file of jsonFiles(join(base, "journeys", name, "nodes"))) {
      const node = readObject(file);
      const type = node._type;
      if (type === null || typeof type !== "object" || Array.isArray(type)) throw new Error(`rhino-local: ${file} has no _type`);
      const typeId = text(type as Record<string, unknown>, "_id", `${file} _type`);
      if (!Object.hasOwn(nodes, typeId)) once(nodes, typeId, {}, file);
      const bucket = nodes[typeId]!;
      // A realm has one node of a type and id, whichever trees use it.
      once(bucket, text(node, "_id", file), node, file);
    }
  }
  const scripts: Record<string, ScriptDocument> = {};
  const owners = new Map<string, string>();
  for (const file of jsonFiles(join(base, "scripts", "scripts-config"))) {
    const script = readObject(file);
    // AIC refuses a script without any one of these (docs/api/04-scripts.md), so no checkout holds one.
    for (const key of ["name", "context", "language"]) text(script, key, file);
    const named = scriptFile(script, file);
    // Two names a pull writes to one file (`a*b` and `ab`) leave one body, and nothing says whose.
    const id = text(script, "_id", file), owner = owners.get(normalize(named));
    if (owner !== undefined && owner !== id) throw new Error(`rhino-local: ${file} and script ${owner} both name ${named}, so one script's source was written over the other's`);
    owners.set(normalize(named), id);
    const body = Buffer.from(sourceUnder(join(base, "scripts"), named, file)).toString("base64");
    once(scripts, text(script, "_id", file), { ...script, script: body } as unknown as ScriptDocument, file);
  }
  const customNodeTypes: Record<string, CustomNodeType> = {};
  for (const name of directories(join(root, "custom-nodes", "nodes"))) {
    const directory = join(root, "custom-nodes", "nodes", name);
    const path = join(directory, `${name}.json`);
    const type = readObject(path);
    const script = sourceUnder(directory, scriptFile(type, path), path);
    once(customNodeTypes, `designer-${text(type, "serviceName", path)}`, { ...type, script } as unknown as CustomNodeType, path);
  }
  const oauthClients: Record<string, Record<string, unknown>> = {};
  for (const file of jsonFiles(join(base, "realm-config", "agents", "OAuth2Client"))) {
    const client = readObject(file);
    once(oauthClients, text(client, "_id", file), client, file);
  }
  const provider = join(base, "services", "oauth-oidc.json");
  return { realm, trees, nodes, scripts, customNodeTypes, oauthClients, ...(existsSync(provider) ? { oauthProvider: readObject(provider) } : {}) };
}
