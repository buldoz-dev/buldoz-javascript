/**
 * Run a program in-process for the user's unit tests (12 § B10, § C4), as
 * buldoz-python's `buldoz.testing.synth`:
 *
 * ```ts
 * import { synth } from "@buldoz-dev/buldoz/testing";
 * const ir = await synth("./main.ts", {
 *   config: { stage: "test", "fake:region": "eu-west-3" },
 *   registries: { fake: "path/to/bundle" },
 * });
 * assertEquals(ir.resources[0].properties.Name, "test-orders");
 * ```
 *
 * No engine, no sandbox, no network: lookups, data sources and the function
 * results the program inspects (`fn:` entries, 20) are answered from the
 * given lock only (a miss throws `RpcError("LockMiss")`); `b.fn.*` needs
 * the engine's built-in bundle in `registries.buldoz`. `known`
 * values and other stacks' values come from the options, autonames stay
 * unresolved. The IR is returned as plain data (the engine's host also
 * validates it against 01; this runner does not).
 *
 * `answers` takes the engine's language-neutral answer lists instead (the
 * format of the front-end conformance cases, 12 § A8): `{known: [{params:
 * {address, path}, result: {value} | {unknown}}], stack_read: [{params,
 * result: {value} | {handle}}]}`, matched like the engine's resolver
 * (`known` on address and path, `stack_read` on the whole params).
 *
 * The entry is imported with a fresh cache key, so its own declarations run
 * on every call; modules it imports keep their state across calls (as
 * Python's module cache does there).
 *
 * `projectNamespaces` and `builtins` mark registries as the engine marks a
 * project provider's (`project: true`) and a built-in's (`builtin`, e.g.
 * `{cmd: "command"}` for `Command`, engine spec 19 § bdz.Command).
 */
import type { Transport } from "./channel.ts";
import { RpcError } from "./errors.ts";
import { buildIR } from "./ir.ts";
import { canonicalize, digest } from "./jcs.ts";
import { resetBundles } from "./registry.ts";
import { resetResources } from "./resource.ts";
import { type Hello, type Json, program, reset } from "./state.ts";
import { SYNTH_VERSION } from "./version.ts";

export interface SynthOptions {
  config?: Record<string, Json>;
  stack?: string;
  project?: string;
  /** Registry bundle directory per namespace (its `manifest.json` names the root). */
  registries?: Record<string, string>;
  /** A lock file path, or its parsed content (`{entries: {…}}`). */
  lock?: string | { entries: Record<string, Json> };
  /** `"<address>#<dotted path>"` → the value known at plan (6c). */
  known?: Record<string, Json>;
  /** Stack name → `{exports: {…}, resources: {…}}` for `StackReference`. */
  stacks?: Record<string, { exports?: Record<string, Json>; resources?: Record<string, Json> }>;
  /** The engine's answer lists (module docstring) instead of `known`/`stacks`. */
  answers?: { known?: Json[]; stack_read?: Json[] };
  /** hello's `previous_stacks` (a stack rename, 14). */
  previousStacks?: string[];
  /** Project providers' namespaces (engine spec 19): marked `project: true`, as the engine marks them. */
  projectNamespaces?: string[];
  /** `{ns: "command"}` for a `project = "buldoz:command"` provider (19 § bdz.Command, `@buldoz-dev/buldoz/command`). */
  builtins?: Record<string, string>;
}

function same(a: Json, b: Json): boolean {
  return canonicalize(a ?? null) === canonicalize(b ?? null);
}

class InProcessChannel implements Transport {
  ir: Json = null;

  constructor(
    readonly hello: Hello,
    readonly lock: { entries: Record<string, Json> },
    readonly known: Record<string, Json>,
    readonly stacks: NonNullable<SynthOptions["stacks"]>,
    readonly answers: NonNullable<SynthOptions["answers"]>,
  ) {}

  request(method: string, params: Record<string, Json>): Json {
    switch (method) {
      case "hello":
        return this.hello;
      case "log":
        return null;
      case "lookup": {
        // `fn:`: a function result the program inspects (20 § Synth-time results)
        const kind = /^(lookup|fn):/.test(String(params.kind)) ? params.kind : `lookup:${params.kind}`;
        return this.locked(kind, params.args ?? {}, params.origin);
      }
      case "data":
        return this.locked(`data:${params.name}`, params.args ?? {}, params.origin);
      case "secret":
        return { handle: { $t: "secret", ref: params.ref } };
      case "known":
        return this.knownAnswer(params);
      case "stack_read":
        return this.stackRead(params);
      case "emit":
        this.ir = params.ir;
        return { ir_hash: digest(params.ir) };
      default:
        throw new RpcError("InvalidArgs", `${method} is not available in buldoz testing.synth`);
    }
  }

  locked(kind: Json, args: Json, origin: Json): Json {
    const entries = this.lock.entries ?? {};
    for (const key of Object.keys(entries).sort()) {
      const entry = entries[key];
      if (entry.kind === kind && same(entry.args, args)) return { value: entry.value, lock_key: key };
    }
    throw new RpcError("LockMiss", `${kind} ${JSON.stringify(args)} is not in the lock file`, origin);
  }

  knownAnswer(params: Json): Json {
    const address = params.address ?? params.node?.address;
    for (const item of this.answers.known ?? []) {
      const want = item.params ?? {};
      if (want.address === address && same(want.path ?? [], params.path ?? [])) return { ...item.result };
    }
    const key = `${address}#${(params.path ?? []).join(".")}`;
    return key in this.known ? { value: this.known[key] } : { unknown: "not given to testing.synth" };
  }

  stackRead(params: Json): Json {
    if (this.answers.stack_read) {
      for (const item of this.answers.stack_read) {
        if (same(item.params, params)) return { ...item.result };
      }
      throw new RpcError("LookupFailed", `no stack_read answer for ${JSON.stringify(params)}`);
    }
    const stack = this.stacks[params.stack] ?? {};
    const [values, name] = "export" in params
      ? [stack.exports ?? {}, params.export]
      : [stack.resources ?? {}, params.address];
    if (!(name in values)) {
      throw new RpcError(
        "LookupFailed",
        `stack ${params.stack} has no '${name}' in testing.synth({stacks})`,
      );
    }
    return { value: values[name] };
  }
}

let imports = 0;

/** Run `entry` in this process and return its IR (module docstring). */
export async function synth(entry: string | URL, options: SynthOptions = {}): Promise<Json> {
  const url = entry instanceof URL ? entry : new URL(entry, new URL(`file://${Deno.cwd()}/`));
  if (url.protocol !== "file:") throw new RpcError("InvalidArgs", `the entry must be a local file: ${url}`);
  const entryPath = decodeURIComponent(url.pathname);
  const root = entryPath.slice(0, entryPath.lastIndexOf("/"));
  const hello: Hello = {
    stack: options.stack ?? "test",
    project: options.project ?? "test",
    backends: {},
    config: { ...(options.config ?? {}) },
    mode: "strict",
    synth_version: SYNTH_VERSION,
    registries: {},
  };
  if (options.previousStacks) hello.previous_stacks = [...options.previousStacks];
  for (const [ns, path] of Object.entries(options.registries ?? {})) {
    const manifest = JSON.parse(Deno.readTextFileSync(`${path}/manifest.json`));
    const absolute = Deno.realPathSync(path);
    hello.registries![ns] = { root: manifest.root, path: absolute };
    const builtin = options.builtins?.[ns];
    if (builtin !== undefined || options.projectNamespaces?.includes(ns)) {
      hello.registries![ns].project = true;
    }
    if (builtin !== undefined) hello.registries![ns].builtin = builtin;
  }
  const lock = typeof options.lock === "string"
    ? JSON.parse(Deno.readTextFileSync(options.lock))
    : options.lock ?? { entries: {} };
  const channel = new InProcessChannel(
    hello,
    lock,
    options.known ?? {},
    options.stacks ?? {},
    options.answers ?? {},
  );
  resetBundles();
  resetResources();
  reset({ root, entry: entryPath, hello, channel });
  try {
    await import(`${url.href}?buldoz-testing=${++imports}`);
    if (program().armed) channel.request("emit", { ir: buildIR() });
  } finally {
    reset();
    resetBundles();
    resetResources();
  }
  if (channel.ir === null) {
    throw new RpcError("NoEmit", "the program declared nothing and did not emit an IR");
  }
  return channel.ir;
}
