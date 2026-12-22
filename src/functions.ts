/**
 * Provider functions in the program (20, 12 § C2): `b.fn.<camelName>(…)`
 * for the engine's built-in `buldoz` bundle, `providers.<ns>.fn.<camelName>(…)`
 * for a namespace's own. Signatures live in the bundles the engine names in
 * `hello.registries`, so the callables are built from the bundle's index as
 * resource classes are, no provider process involved.
 *
 * A call is **lazy**: it checks the arity (`fe.invalid_value`) and the
 * sensitivity (`fe.sensitive_function_arg`) of its arguments and returns an
 * unknown Output holding the IR call node
 * `{"$t": "fn", "fn": "buldoz::cidrsubnet@1", "args": […], "origin"}`, which
 * the engine evaluates at plan. The ref is pinned here (20 § Reference
 * grammar): a built-in name to its only `@<v>` key, else `manifest.defaults`;
 * a provider function has no version.
 *
 * **Inspecting** a result at synth (`Number()`, iteration, `.length`,
 * indexing) needs its value: every argument must be a literal (nested calls
 * are inspected in turn), else `fe.unknown_at_synth`; the value comes from
 * the lock-backed `lookup` RPC of kind `fn:<pinned ref>`, no backend and
 * `args: {"args": […]}` (20 § Synth-time results). `apply` over a result
 * resolves its arguments like any value known at plan (12 § A4).
 *
 * `b.fn.templatefile(path, vars)` is the one built-in whose binding is not
 * its entry's signature (20 § templatefile@1, 12 § A10): it reads the file
 * at synth and calls `buldoz::templatefile@1` over its text, so no path
 * reaches the IR.
 */
import { BuldozError, UnknownAtSynth } from "./errors.ts";
import { here } from "./origin.ts";
import { type Bundle, bundle, didYouMean, jsName } from "./registry.ts";
import { anySensitive, type Marks, Output, setInspect, toIR } from "./output.ts";
import { call, type Json, program } from "./state.ts";

/** A bundle index key naming a function (`<ns>::<name>`), not a type: the namespace is followed by `::`. */
export function isFunctionRef(key: string): boolean {
  const colon = key.indexOf(":");
  return colon >= 0 && key[colon + 1] === ":";
}

export function isCall(ir: Json): boolean {
  return ir !== null && typeof ir === "object" && !Array.isArray(ir) && ir.$t === "fn";
}

/** `{camelName: pinned ref}` of a bundle's functions; an ambiguous name is left out. */
export function pinnedFunctions(index: Record<string, string>, manifest: Json): Map<string, string> {
  const versions = new Map<string, string[]>();
  for (const key of Object.keys(index)) {
    if (!isFunctionRef(key)) continue;
    const name = key.split("::", 2)[1].split("@", 1)[0];
    if (!versions.has(name)) versions.set(name, []);
    versions.get(name)!.push(key);
  }
  const defaults: Record<string, string> = manifest?.defaults ?? {};
  const out = new Map<string, string>();
  for (const [name, keys] of [...versions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const plain = `${keys[0].split("::", 1)[0]}::${name}`;
    const ref = keys.includes(plain)
      ? plain
      : keys.length === 1
      ? keys[0]
      : keys.includes(defaults[plain])
      ? defaults[plain]
      : null;
    if (ref !== null) out.set(jsName(name), ref);
  }
  return out;
}

function signature(ref: string, params: Json[]): string {
  return `${ref}(${params.map((p) => p.name + (p.variadic ? "..." : "")).join(", ")})`;
}

/** One call: the IR node, as an unknown Output. */
export function callFunction(ref: string, loaded: Bundle, args: unknown[]): Output<Json> {
  const origin = here();
  const entry = loaded.functionEntry(ref);
  const params: Json[] = entry.params ?? [];
  const variadic = params.length > 0 && params[params.length - 1].variadic === true;
  const fixed = variadic ? params.length - 1 : params.length;
  if (variadic ? args.length < fixed : args.length !== fixed) {
    const expected = variadic ? `at least ${fixed}` : String(fixed);
    throw new BuldozError(
      `${signature(ref, params)} takes ${expected} argument${fixed === 1 ? "" : "s"}, ${args.length} given`,
      origin,
      "fe.invalid_value",
    );
  }
  const irArgs = args.map((value, i) => {
    const marks: Marks = [];
    const ir = toIR(value, ["fn", ref, i], marks);
    if (marks.length || anySensitive(value)) {
      const name = params.length ? params[Math.min(i, params.length - 1)].name : String(i);
      throw new BuldozError(
        `${ref}: argument '${name}' is sensitive; a function result would be a plan-visible derivative of a ` +
          "secret — use the engine's HMACs, a generator, or cel() at apply (20 § Sensitivity)",
        origin,
        "fe.sensitive_function_arg",
      );
    }
    return ir;
  });
  program().registriesUsed.add(ref.split("::", 1)[0]);
  const node: Json = { $t: "fn", fn: ref, args: irArgs };
  if (origin !== null) {
    node.origin = { file: origin.file, line: origin.line };
    if (origin.column !== undefined) node.origin.column = origin.column;
  }
  return new Output(node, { known: false });
}

/** The `fn` member of a namespace: one callable per function of the bundle, by camelCase name. */
export function functionsOf(
  ns: string,
  loaded: Bundle,
): Record<string, (...args: unknown[]) => Output<Json>> {
  const pinned = pinnedFunctions(loaded.index, loaded.manifest);
  const made = new Map<string, (...args: unknown[]) => Output<Json>>();
  return new Proxy({}, {
    get(_, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      const ref = pinned.get(prop);
      if (ref === undefined) {
        throw new BuldozError(
          `registry ${ns} has no function '${prop}'${didYouMean(prop, pinned.keys())}`,
          here(),
          "fe.unknown_property",
        );
      }
      let fn = made.get(prop);
      if (fn === undefined) {
        fn = (...args: unknown[]) => callFunction(ref, loaded, args);
        Object.defineProperty(fn, "name", { value: prop });
        made.set(prop, fn);
      }
      return fn;
    },
    has(_, prop) {
      return typeof prop === "string" && pinned.has(prop);
    },
    ownKeys() {
      return [...pinned.keys()];
    },
    getOwnPropertyDescriptor(_, prop) {
      return typeof prop === "string" && pinned.has(prop)
        ? { enumerable: true, configurable: true, writable: false }
        : undefined;
    },
  });
}

/**
 * The type of `b.fn`. Loose by itself (any name, any arguments), like
 * `ProviderRegistry`; the `buldoz.d.ts` stub `bdz sdk stubs` writes
 * augments it with the built-in catalog's signatures
 * (`declare module "@buldoz-dev/buldoz" { interface BuiltinFunctions … }`).
 */
export interface BuiltinFunctions {
  // deno-lint-ignore no-explicit-any
  readonly [name: string]: (...args: any[]) => Output<any>;
}

let builtin: { key: string; fns: Json } | null = null;

function builtinFunctions(): Json {
  const loaded = bundle("buldoz");
  const key = `${loaded.root}\0${loaded.path}`;
  if (builtin === null || builtin.key !== key) builtin = { key, fns: functionsOf("buldoz", loaded) };
  return builtin.fns;
}

/**
 * `b.fn.templatefile(path, vars)`: the Terraform template file at `path` — a
 * string (relative to the program root) or a `URL` — read now, its bytes
 * decoded as UTF-8 with their line ends and byte order mark kept; the result
 * is the lazy `buldoz::templatefile@1` call over its text and `vars` (20 §
 * templatefile@1). A file that cannot be read as UTF-8 is `fe.invalid_value`.
 */
export function templatefile(path: string | URL, vars: Record<string, unknown> = {}): Output<string> {
  const origin = here();
  if (!(typeof path === "string" || path instanceof URL)) {
    throw new BuldozError(
      "templatefile: the path must be a string or a URL known at synth, not " +
        (path === null
          ? "null"
          : typeof path === "object"
          ? (path as object).constructor?.name ?? "an object"
          : typeof path),
      origin,
      "fe.invalid_value",
    );
  }
  if (vars === null || typeof vars !== "object" || Array.isArray(vars) || vars instanceof Output) {
    throw new BuldozError(
      "templatefile: vars must be an object of names to values",
      origin,
      "fe.invalid_value",
    );
  }
  const shown = typeof path === "string" ? path : path.href;
  const file = typeof path === "string" && !path.startsWith("/") ? `${program().root}/${path}` : path;
  let bytes: Uint8Array;
  try {
    bytes = Deno.readFileSync(file);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(":")[0] : String(error);
    throw new BuldozError(`templatefile: cannot read '${shown}': ${reason}`, origin, "fe.invalid_value");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BuldozError(`templatefile: '${shown}' is not UTF-8`, origin, "fe.invalid_value");
  }
  return builtinFunctions().templatefile(text, vars);
}

/** `b.fn.cidrsubnet(…)`: the engine's built-in functions (20 § The built-in provider). */
export const fn: BuiltinFunctions = new Proxy({} as Json, {
  get(_, prop) {
    if (typeof prop === "symbol" || prop === "then") return undefined;
    if (prop === "templatefile") return templatefile;
    return builtinFunctions()[prop];
  },
});

// ---------------------------------------------------------------------------- values at synth

/**
 * `[known, value]` of a call node at synth, through the `fn:` lookup.
 * `resolve` (apply, 12 § A4) resolves an argument like any value known at
 * plan; without it (direct inspection) arguments must be literals.
 */
export function callValue(
  node: Json,
  what: string,
  resolve?: (ir: Json) => [boolean, Json],
): [boolean, Json] {
  const plain: Json[] = [];
  for (const [i, arg] of (node.args ?? []).entries()) {
    const [known, value] = resolve ? resolve(arg) : literal(arg, what);
    if (!known) {
      if (resolve) return [false, null];
      throw new UnknownAtSynth(
        `${what} of ${node.fn}(…), whose argument ${i + 1} is only known at apply: a function result is ` +
          "computed at synth only over literal arguments; use cel() for a lazy expression or apply() " +
          "(12 § B3, 20 § Synth-time results)",
        node.origin ?? here(),
      );
    }
    plain.push(value);
  }
  return [true, lookupCall(node.fn, plain, node.origin ?? null)];
}

function literal(ir: Json, what: string): [boolean, Json] {
  if (Array.isArray(ir)) {
    const out = [];
    for (const v of ir) {
      const [ok, value] = literal(v, what);
      if (!ok) return [false, null];
      out.push(value);
    }
    return [true, out];
  }
  if (ir === null || typeof ir !== "object") return [true, ir];
  if (ir.$t === "lit") return [true, ir.v];
  if (ir.$t === "fn") return callValue(ir, what);
  if (ir.$t !== undefined) return [false, null];
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(ir)) {
    const [ok, value] = literal(v, what);
    if (!ok) return [false, null];
    out[k] = value;
  }
  return [true, out];
}

setInspect((node, what) => callValue(node, what)[1]);

const values = new WeakMap<object, Map<string, Json>>();

/** The `fn:` lookup (06, 20 § Synth-time results), once per distinct call and synth. */
function lookupCall(ref: string, args: Json[], origin: Json): Json {
  const state = program();
  let cache = values.get(state);
  if (cache === undefined) values.set(state, cache = new Map());
  const key = JSON.stringify([ref, args]);
  if (!cache.has(key)) {
    const answer = call("lookup", { kind: `fn:${ref}`, backend: null, args: { args }, origin });
    state.consumed[answer.lock_key] = answer.value;
    cache.set(key, answer.value);
  }
  return structuredClone(cache.get(key));
}
