/** Reads the journeys of a pulled configuration checkout into the shape `JourneyConfig` takes. */
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { directories, jsonFiles, readObject, scriptFile, source, text } from "../files.ts";
import type { CustomNodeType } from "./extra-nodes.ts";
import type { JourneyConfigInput, NodeDocument, ScriptDocument, TreeDocument } from "./types.ts";

/**
 * Read one realm's journeys, their nodes and every script from `root`, the directory that holds
 * `realms/`:
 *
 * - `realms/<realm>/journeys/<tree>/<tree>.json`, with one file per node anywhere under its `nodes/`
 *   (a Page node's children sit in a directory named after the page);
 * - `realms/<realm>/scripts/scripts-config/<id>.json`, each naming its source under `scripts/`;
 * - `custom-nodes/nodes/<name>/<name>.json`, for journeys that use Node Designer types.
 */
export function readExportedJourneys(root: string, realm = "alpha"): JourneyConfigInput {
  const base = join(root, "realms", realm);
  const trees: Record<string, TreeDocument> = {};
  const nodes: Record<string, Record<string, NodeDocument>> = {};
  for (const name of directories(join(base, "journeys"), true)) {
    const path = join(base, "journeys", name, `${name}.json`);
    const tree = readObject(path);
    trees[text(tree, "_id", path)] = tree as TreeDocument;
    for (const file of jsonFiles(join(base, "journeys", name, "nodes"))) {
      const node = readObject(file);
      const type = node._type;
      if (type === null || typeof type !== "object" || Array.isArray(type)) throw new Error(`rhino-local: ${file} has no _type`);
      const bucket = nodes[text(type as Record<string, unknown>, "_id", `${file} _type`)] ??= {};
      const id = text(node, "_id", file);
      // A realm has one node of a type and id, whichever trees use it.
      const other = Object.hasOwn(bucket, id) ? bucket[id] : undefined;
      if (other && !isDeepStrictEqual(other, node)) throw new Error(`rhino-local: ${file} differs from another file for the same node, ${id}`);
      bucket[id] = node;
    }
  }
  const scripts: Record<string, ScriptDocument> = {};
  for (const file of jsonFiles(join(base, "scripts", "scripts-config"))) {
    const script = readObject(file);
    scripts[text(script, "_id", file)] = { ...script, script: Buffer.from(source(join(base, "scripts", scriptFile(script, file)))).toString("base64") } as unknown as ScriptDocument;
  }
  const customNodeTypes: Record<string, CustomNodeType> = {};
  for (const name of directories(join(root, "custom-nodes", "nodes"))) {
    const directory = join(root, "custom-nodes", "nodes", name);
    const path = join(directory, `${name}.json`);
    const type = readObject(path);
    customNodeTypes[`designer-${text(type, "serviceName", path)}`] =
      { ...type, script: source(join(directory, scriptFile(type, path))) } as unknown as CustomNodeType;
  }
  return { realm, trees, nodes, scripts, customNodeTypes };
}
