/** Small top-level functions of the API (12 § B7, § B8): exports, lookups, moves. */
import { BuldozError } from "./errors.ts";
import { nodeOrigin } from "./origin.ts";
import { type Marks, toIR } from "./output.ts";
import { camelToSnake } from "./registry.ts";
import { defaultProvider, type Provider } from "./resource.ts";
import { arm, call, type Json, program } from "./state.ts";

const EXPORT_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Declare an export (16): stored as a pointer, never a value. Also exported
 * as `export` (`import { export as exportValue }` is not needed: `b.export`
 * works on the namespace import); module-level `export const` is not read.
 */
export function exportValue(name: string, value: unknown): void {
  const origin = nodeOrigin();
  if (typeof name !== "string" || !EXPORT_NAME.test(name)) {
    let hint = "";
    if (typeof name === "string") {
      const snake = camelToSnake(name).replace(/^_+|_+$/g, "");
      if (EXPORT_NAME.test(snake)) hint = `; did you mean '${snake}'?`;
    }
    throw new BuldozError(
      `export name ${JSON.stringify(name)} must match [a-z][a-z0-9_]{0,63} (01)${hint}`,
      origin,
      "fe.invalid_export",
    );
  }
  const state = program();
  if (state.exports.has(name)) {
    const first = state.exportOrigins.get(name);
    throw new BuldozError(
      `export '${name}' is declared twice (first at ${first.file}:${first.line})`,
      origin,
      "fe.invalid_export",
    );
  }
  const marks: Marks = [];
  const ir = toIR(value, ["outputs", name], marks);
  if (marks.some(([, literal]) => literal)) {
    // 15/16: an export is stored as a definition; a sensitive literal would be stored (and shown) in clear.
    throw new BuldozError(
      `export '${name}' holds a sensitive literal: export a secretRef(...) or the resource attribute instead`,
      origin,
      "fe.sensitive_literal",
    );
  }
  state.exports.set(name, ir);
  state.exportOrigins.set(name, origin);
  arm();
}

/**
 * Low-level lock-backed lookup (06 `lookup`): the engine answers from the
 * lock file (or resolves and pins, outside strict mode). The consumed entry
 * counts in the IR's `lock_hash`.
 */
export function lookup(
  kind: string,
  args: Record<string, unknown> = {},
  opts: { provider?: Provider } = {},
): Json {
  const origin = nodeOrigin();
  const ns = kind.slice(kind.indexOf(":") + 1).split(".", 1)[0];
  const provider = opts.provider ?? defaultProvider(ns, origin);
  const answer = call("lookup", { kind, backend: provider.ir(), args: args ?? {}, origin });
  program().consumed[answer.lock_key] = answer.value;
  return answer.value;
}

/** Low-level lock-backed inventory read (06 `inventory`): `[{pid, properties, tags}]`. */
export function inventory(
  typeName: string,
  filter: Record<string, unknown> = {},
  opts: { provider?: Provider } = {},
): Json[] {
  const origin = nodeOrigin();
  const ns = typeName.split(":", 1)[0];
  const provider = opts.provider ?? defaultProvider(ns, origin);
  const answer = call("inventory", {
    type: typeName,
    backend: { ...provider.ir(), id: provider.backendId },
    filter: filter ?? {},
    origin,
  });
  program().consumed[answer.lock_key] = answer.value;
  return [...(answer.value.items ?? [])];
}

export const DATA_SOURCE_MARK = "__buldoz_data_source__";

const DATA_SOURCE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DATA_SOURCE_MODULE = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/**
 * A user data source (06 § User data sources, Deno form; 12 § C4): `fn` runs
 * in the engine's data-source worker — outside the synth sandbox, network
 * allowed, resolve-phase credentials — and its JSON result is pinned in
 * `buldoz.lock` like a lookup. In the program, calling the returned function
 * sends the `data` RPC; `fn` itself never runs during synth.
 *
 * Declare it as a top-level named export of a module of the project (not the
 * entry): `export const latestAmi = b.dataSource("latestAmi", async (args) =>
 * …)`. The name is the export's name, repeated so the engine can check the
 * declaration statically before running anything; `fn` takes one object
 * argument, the lock entry's `args`.
 */
export function dataSource<A extends Record<string, unknown>, R>(
  name: string,
  fn: (args: A) => R | Promise<R>,
): (args?: A) => Json {
  if (typeof name !== "string" || !DATA_SOURCE_NAME.test(name) || typeof fn !== "function") {
    throw new BuldozError(
      `dataSource(name, fn): name is the export's name (${JSON.stringify(name)} given)`,
      nodeOrigin(),
      "fe.invalid_data_source",
    );
  }
  const declaredAt = nodeOrigin();
  const stub = (args: A = {} as A): Json => {
    const origin = nodeOrigin();
    const qualified = `${moduleOf(name, declaredAt.file, origin)}:${name}`;
    const answer = call("data", { name: qualified, args: args ?? {}, origin });
    program().consumed[answer.lock_key] = answer.value;
    return answer.value;
  };
  // What the worker checks on the export; __wrapped__ is the user's body it runs.
  Object.assign(fn, { [DATA_SOURCE_MARK]: true });
  Object.assign(stub, { [DATA_SOURCE_MARK]: true, __wrapped__: fn });
  return stub;
}

/** The `data` name's module part: the defining file, root-relative, `/` → `.`, suffix dropped. */
function moduleOf(name: string, file: string, origin: Json): string {
  const entry = program().entry;
  const stem = file.replace(/\.(ts|mts|js|mjs)$/, "");
  const module = stem.replaceAll("/", ".");
  if (file.startsWith("/") || file === "<unknown>" || !DATA_SOURCE_MODULE.test(module)) {
    throw new BuldozError(
      `data source '${name}': declare it in a module of the project (under the program root, ` +
        `path segments as identifiers; declared at ${file})`,
      origin,
      "fe.invalid_data_source",
    );
  }
  if (entry && entry.endsWith("/" + file)) {
    throw new BuldozError(
      `data source '${name}': declare it in a module of its own, not the entry (the worker imports ` +
        "the module; importing the entry would run the program, 06 § User data sources)",
      origin,
      "fe.invalid_data_source",
    );
  }
  return module;
}

/** The resource at `address` is moving to stack `toStack` (14 § Source side). */
export function movedOut(address: string, toStack: string): void {
  const origin = nodeOrigin();
  if (typeof address !== "string" || !address || typeof toStack !== "string" || !toStack) {
    throw new BuldozError(
      "movedOut(address, toStack) takes two non-empty strings",
      origin,
      "fe.invalid_move",
    );
  }
  const state = program();
  if (state.resources.has(address)) {
    throw new BuldozError(
      `movedOut('${address}'): the program still declares ${address}; remove it`,
      origin,
      "fe.invalid_move",
    );
  }
  if ((state.movedOut.get(address) ?? toStack) !== toStack) {
    throw new BuldozError(`movedOut('${address}') names two stacks`, origin, "fe.invalid_move");
  }
  state.movedOut.set(address, toStack);
  arm();
}
