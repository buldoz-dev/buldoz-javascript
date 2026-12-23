/**
 * `bdz.Command` in TypeScript (engine spec 19 § bdz.Command, PP5-2): the
 * typed wrapper of the provider SDK's built-in project provider
 * `buldoz:command`, emitting the node buldoz-python's `buldoz.command.Command`
 * emits for the same program (the shared front-end cases `command-*`).
 *
 * ```toml
 * # buldoz.toml (the built-in is Python's: it runs on python whatever [project] runtime says)
 * [providers]
 * cmd = { project = "buldoz:command" }   # allow.run is implied
 * ```
 *
 * ```ts
 * import * as b from "@buldoz-dev/buldoz";
 * import { Command } from "@buldoz-dev/buldoz/command";
 *
 * new Command("seed-db", {
 *   create: ["./ops/seed.sh", db.endpoint],          // argv: no shell
 *   delete: "./ops/unseed.sh || true",               // string: /bin/sh -c (interpreter: [...])
 *   environment: { PGPASSWORD: b.secretRef("ssm:/db/password") },
 *   triggers: [schemaHash],
 * });
 * ```
 *
 * It emits a `<kind>:Command` node, `<kind>` being the `[providers]` entry
 * with `project = "buldoz:command"` (hello marks it `"builtin": "command"`):
 * the only one, or the namespace of `opts.provider`.
 * `b.providers.<kind>.Command` is the raw registry class. What it adds to the
 * generic resource:
 *
 * - without `update`, every input is in `lifecycle.replace_on_paths`: any
 *   change replaces (the delete command, then the create command);
 * - `triggers: [...]` → `lifecycle.replace_on` (one entry per trigger);
 * - `stdout` / `stderr` are recorded (their digests), **not referencable**:
 *   reading them is `fe.not_referencable`, with the way out;
 * - `opts.additionalSecretOutputs: ["stdout"]` also hides the stream from the
 *   worker's log (the `secret_outputs` input, outside the diff).
 *
 * No callables (decided 12-23): a function given as a command is refused at
 * synth (`fe.invalid_value`). The built-in runs on Python and there is no Deno
 * built-in host to call TypeScript code; a `{call: "module:function"}` names a
 * Python function in a `code` dir, as a Python program's wrapper records it.
 */
import { BuldozError } from "./errors.ts";
import { nodeOrigin } from "./origin.ts";
import { checkOptions, type ResourceOptions } from "./options.ts";
import { type Input, isPlainObject, type Marks, Output, RESOURCE, toIR } from "./output.ts";
import { type Bundle, bundle, TypeInfo } from "./registry.ts";
import { Provider, Resource, type ResourceState } from "./resource.ts";
import { hello, type Json } from "./state.ts";

const BUILTIN = "command";
const STREAMS = ["stdout", "stderr"];
const INPUTS = ["create", "update", "delete", "environment", "dir", "interpreter"];
const DECLARE =
  'declare it in buldoz.toml: [providers] cmd = { project = "buldoz:command" } (19 § bdz.Command)';
const NO_CALLABLES =
  "a TypeScript function cannot be a command: the buldoz:command built-in runs on Python and " +
  "there is no Deno built-in host to call it (19 § bdz.Command); give an argv array or a string (a script " +
  "of the project), or write the function in a Python program";

/** A command: an argv array (no shell), a string (run with the interpreter) or `{call: "module:function"}`. */
export type CommandLine = Input<string> | Input<string | number>[] | { call: string };

export interface CommandArgs {
  /** Run at create (required). */
  create: CommandLine;
  /** Run on an update; absent: any change of an input replaces (the delete command, then create). */
  update?: CommandLine;
  /** Run on delete — from the row, so also once the node left the program. */
  delete?: CommandLine;
  /** Variables added to the command's environment (secret refs allowed). */
  environment?: Record<string, unknown>;
  /** Working directory, under the project root. */
  dir?: Input<string>;
  /** Runs the string form (default `["/bin/sh", "-c"]`). */
  interpreter?: Input<string>[];
  /** Values whose change replaces the command (`lifecycle.replace_on`). */
  triggers?: unknown[];
}

function notReferencable(typeName: string, stream: string): string {
  return `${typeName}.${stream} is recorded, not referencable: the row keeps its digest, never the text ` +
    "(19 § bdz.Command). A result the program needs is a data source (b.dataSource, 06 § User data " +
    "sources); a script that manages something with state deserves its own project provider with a real read " +
    "(19) — then drift, import and rebuild exist";
}

/** The namespaces whose provider is the built-in `buldoz:<name>` (hello marks them `builtin`). */
export function builtinNamespaces(name: string): string[] {
  return Object.entries(hello().registries ?? {})
    .filter(([, spec]) => isPlainObject(spec) && spec.builtin === name)
    .map(([ns]) => ns)
    .sort();
}

/** The `buldoz:command` namespace this node goes to. */
function namespaceOf(provider: unknown, origin: Json): string {
  const found = builtinNamespaces(BUILTIN);
  if (provider instanceof Provider) {
    if (!found.includes(provider.ns)) {
      throw new BuldozError(
        `Command: provider ${provider.backendId} is not a buldoz:command provider (${
          found.join(", ") || "none declared"
        }); ${DECLARE}`,
        origin,
        "fe.wrong_provider",
      );
    }
    return provider.ns;
  }
  if (found.length === 1) return found[0];
  if (!found.length) {
    throw new BuldozError(
      `Command: no buldoz:command provider in this project; ${DECLARE}`,
      origin,
      "fe.no_provider",
    );
  }
  throw new BuldozError(
    `Command: several buldoz:command providers (${found.join(", ")}): pass ` +
      "{ provider: new b.providers.<ns>.Provider(...) } in the options",
    origin,
    "fe.ambiguous_provider",
  );
}

const infos = new WeakMap<Bundle, TypeInfo>();

function commandInfo(ns: string): TypeInfo {
  const loaded = bundle(ns);
  let info = infos.get(loaded);
  if (info === undefined) {
    const typeName = `${ns}:Command`;
    if (!(typeName in loaded.index)) {
      throw new BuldozError(
        `[providers] ${ns}: its bundle has no ${typeName} (is it project = "buldoz:command"?)`,
        null,
        "fe.no_registry",
      );
    }
    infos.set(loaded, info = new TypeInfo(typeName, loaded.entry(typeName)));
  }
  return info;
}

function kindName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return (value as object).constructor?.name ?? "object";
  return typeof value;
}

/** One command input as the node records it: an argv array, a string, or `{call: "module:function"}`. */
function commandLine(value: unknown, what: string, origin: Json): Json {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Output || typeof value === "string") return value;
  if (typeof value === "function") {
    throw new BuldozError(`Command ${what}: ${NO_CALLABLES}`, origin, "fe.invalid_value");
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (
      keys.length === 1 && keys[0] === "call" && typeof value.call === "string" && value.call.includes(":")
    ) {
      return { call: value.call };
    }
    throw new BuldozError(
      `Command ${what}: an object is {call: "module:function"}`,
      origin,
      "fe.invalid_value",
    );
  }
  if (Array.isArray(value)) {
    if (!value.length) throw new BuldozError(`Command ${what}: an empty argv`, origin, "fe.invalid_value");
    for (const item of value) {
      if (!(typeof item === "string" || typeof item === "number" || item instanceof Output)) {
        throw new BuldozError(
          `Command ${what}: argv items are strings (or values), not ${kindName(item)}`,
          origin,
          "fe.invalid_value",
        );
      }
    }
    return [...value];
  }
  throw new BuldozError(
    `Command ${what}: give an argv array or a string (run with the interpreter), not ${kindName(value)}`,
    origin,
    "fe.invalid_value",
  );
}

/** Python's ordering of tuples of path parts (numbers before strings when they meet). */
function comparePaths(a: Json[], b: Json[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (typeof a[i] !== typeof b[i]) return typeof a[i] === "number" ? -1 : 1;
    return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

/** The sorted union of path lists. */
function pathUnion(...lists: Json[][][]): Json[][] {
  const unique = new Map<string, Json[]>();
  for (const path of lists.flat()) unique.set(JSON.stringify(path), path);
  return [...unique.values()].sort(comparePaths);
}

/**
 * `bdz.Command` (module doc): `new Command(name, {create, update, delete,
 * environment, dir, interpreter, triggers}, opts?)`.
 */
export class Command extends Resource {
  constructor(name: string, args: CommandArgs, opts?: ResourceOptions) {
    const origin = nodeOrigin();
    const checked = checkOptions(opts);
    const info = commandInfo(namespaceOf(checked.provider, origin));
    if (!isPlainObject(args)) {
      throw new BuldozError("Command: args must be an object ({create, ...})", origin, "fe.invalid_value");
    }
    if (args.create === undefined || args.create === null) {
      throw new BuldozError("Command: create is required", origin, "fe.missing_required");
    }
    const props: Record<string, unknown> = {
      create: commandLine(args.create, "create", origin),
      update: commandLine(args.update, "update", origin),
      delete: commandLine(args.delete, "delete", origin),
      environment: args.environment,
      dir: args.dir,
      interpreter: args.interpreter,
    };
    const hidden = [...new Set(checked.additionalSecretOutputs.filter((s) => STREAMS.includes(s)))].sort();
    if (hidden.length) props.secret_outputs = hidden;
    super(info, name, props, opts);

    const node = (this[RESOURCE] as ResourceState).node;
    const lifecycle: Record<string, Json> = node.lifecycle ?? {};
    const triggers = args.triggers;
    if (triggers !== undefined && triggers !== null) {
      if (!Array.isArray(triggers)) {
        throw new BuldozError("Command triggers is an array of values", origin, "fe.invalid_value");
      }
      const marks: Marks = [];
      const entries = triggers.map((t) => toIR(t, ["lifecycle", "replace_on"], marks));
      if (marks.some(([, literal]) => literal)) {
        // lifecycle values have no sensitive_paths: the plaintext would sit unmarked in the IR (15)
        throw new BuldozError(
          "Command triggers hold a sensitive value: use a secretRef(...), a resource attribute, or " +
            "nonsensitive(...) of a digest of it",
          origin,
          "fe.sensitive_literal",
        );
      }
      if (entries.length) lifecycle.replace_on = [...(lifecycle.replace_on ?? []), ...entries];
    }
    if (args.update === undefined || args.update === null) {
      // 19 § bdz.Command: no update command → any change of an input replaces
      lifecycle.replace_on_paths = pathUnion(lifecycle.replace_on_paths ?? [], INPUTS.map((n) => [n]));
    }
    if (hidden.length) {
      // a display setting, never a change to run a command for
      lifecycle.ignore_changes = pathUnion(lifecycle.ignore_changes ?? [], [["secret_outputs"]]);
    }
    if (Object.keys(lifecycle).length) node.lifecycle = lifecycle;
    else delete node.lifecycle;
  }

  /** Recorded, not referencable (module doc): reading it is `fe.not_referencable`. */
  get stdout(): never {
    throw new BuldozError(
      notReferencable((this[RESOURCE] as ResourceState).info.typeName, "stdout"),
      nodeOrigin(),
      "fe.not_referencable",
    );
  }

  /** Recorded, not referencable (module doc): reading it is `fe.not_referencable`. */
  get stderr(): never {
    throw new BuldozError(
      notReferencable((this[RESOURCE] as ResourceState).info.typeName, "stderr"),
      nodeOrigin(),
      "fe.not_referencable",
    );
  }
}
