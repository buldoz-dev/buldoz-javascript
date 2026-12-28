/** Build the IR of the program (01) from the declared state, when the program returns. */
import { createHash } from "node:crypto";
import { digest } from "./jcs.ts";
import { hello, type Json, program } from "./state.ts";
import { checkResources } from "./resource.ts";
import { expandComponentDependencies } from "./components.ts";

export const BULDOZ_VERSION = "0.1.0";
const SOURCE = /\.(?:[cm]?[jt]sx?|json)$/;
const SKIP_DIRS = new Set(["node_modules", "vendor"]);

/**
 * `sources_hash`: every program source under the root (TypeScript,
 * JavaScript, JSON), relative path → sha256. Python hashes the modules it
 * imported; Deno has no module registry to ask, so the root's sources stand
 * in (dot directories, `node_modules` and `vendor` aside).
 */
function sourcesHash(root: string): string {
  const files: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    let entries: Deno.DirEntry[];
    try {
      entries = [...Deno.readDirSync(dir)];
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith(".")) continue;
      const path = `${dir}/${entry.name}`;
      const relative = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory && !SKIP_DIRS.has(entry.name)) walk(path, relative);
      else if (entry.isFile && SOURCE.test(entry.name)) {
        files[relative] = createHash("sha256").update(Deno.readFileSync(path)).digest("hex");
      }
    }
  };
  walk(root, "");
  return digest(files);
}

export function buildIR(): Json {
  checkResources(); // 12 § A9: required lists with an add… method, checked when synth ends
  expandComponentDependencies(); // 12 § B5: components in dependsOn → the resources under them
  const state = program();
  const answer = hello();
  const registries = answer.registries ?? {};
  const namespaces = [
    ...new Set([...state.registriesUsed, ...[...state.providers.values()].map((p) => p.ns)]),
  ].sort();
  const sortedKeys = <T>(map: Map<string, T>) => [...map.keys()].sort();
  const ir: Json = {
    ir_version: "0.1",
    stack: answer.stack,
    program: {
      entry: state.entry.startsWith(state.root + "/")
        ? state.entry.slice(state.root.length + 1)
        : state.entry,
      sources_hash: sourcesHash(state.root),
      buldoz: BULDOZ_VERSION,
      runtime: `deno ${Deno.version.deno}`,
    },
    lock_hash: digest(state.consumed),
    registries: Object.fromEntries(
      namespaces.filter((ns) => ns in registries).map((ns) => [ns, registries[ns].root]),
    ),
    backends: Object.fromEntries(sortedKeys(state.providers).map((id) => [id, state.providers.get(id).ir()])),
    resources: sortedKeys(state.resources).map((a) => state.resources.get(a).node),
  };
  if (state.exports.size) {
    ir.outputs = Object.fromEntries(sortedKeys(state.exports).map((n) => [n, state.exports.get(n)]));
  }
  if (state.stackReads.length) ir.stack_reads = [...state.stackReads];
  if (state.knownReads.length) ir.known_reads = [...state.knownReads];
  if (state.movedOut.size) {
    ir.moved_out = sortedKeys(state.movedOut).map((address) => ({
      address,
      to_stack: state.movedOut.get(address),
    }));
  }
  return ir;
}
