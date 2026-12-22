/**
 * `Output.apply` (12 § A4): run on values known at plan, trace otherwise.
 *
 * 1. Known at plan → run for real: a literal, a known Output, a reference
 *    to a property this program set literally, or a reference the engine
 *    answers through the `known` RPC (each answer recorded in `known_reads`,
 *    as the engine records it).
 * 2. Not known → trace: `fn` runs once with a token in place of each unknown
 *    input; a result carrying every token intact becomes an interp / ref /
 *    structure; anything else (an exception, a damaged or missing token) is
 *    an error naming `cel()` and the two-apply way out.
 *
 * `fn` must be synchronous and pure; it runs at most once per synth for a
 * given function and inputs.
 */
import { BuldozError } from "./errors.ts";
import { digest } from "./jcs.ts";
import { here } from "./origin.ts";
import { anySensitive, jsonText, type Marks, Output, setApply, stripPrivate, toIR } from "./output.ts";
import { call, type Json, program } from "./state.ts";
import { callValue } from "./functions.ts";

const HINT =
  "use cel(...) for an expression the engine evaluates later, or split the change over two applies so " +
  "the value is known at plan (12 § A4)";
const UNKNOWN = Symbol("unknown");

const functionIds = new WeakMap<object, number>();
let nextFunctionId = 1;

function fnId(fn: object): number {
  let id = functionIds.get(fn);
  if (id === undefined) functionIds.set(fn, id = nextFunctionId++);
  return id;
}

function inputsKey(inputs: Json): string {
  const marks: Marks = [];
  try {
    const ir = toIR(inputs, [], marks);
    return JSON.stringify([ir, marks.map(([p, lit]) => [p, lit]).sort()]);
  } catch {
    return `id:${Math.random()}`; // not cacheable
  }
}

export function apply(output: Output<Json>, fn: (value: Json) => Json): Output<Json> {
  const origin = here();
  const inputs = output._inputs !== null ? output._inputs : output;
  const sensitive = output._sensitive || anySensitive(inputs);
  const key = `${fnId(fn)}:${inputsKey(inputs)}`;
  const cached = program().applyCache.get(key);
  if (cached !== undefined && cached[0] === fn) return cached[1] as Output<Json>;

  let out: Output<Json>;
  const resolved = resolveAll(inputs);
  if (resolved !== UNKNOWN) {
    const result = fn(resolved);
    refuseAsync(result, origin);
    out = Output.create(result);
    if (sensitive && !out._sensitive) {
      out = new Output(out._value, {
        known: out._known,
        sensitive: true,
        inputs: out._inputs,
        secretText: !out._known,
      });
    }
  } else {
    out = trace(fn, inputs, sensitive, origin);
  }
  program().applyCache.set(key, [fn, out]);
  return out;
}
setApply(apply);

function refuseAsync(result: Json, origin: Json): void {
  if (
    result && typeof result === "object" && !(result instanceof Output) && typeof result.then === "function"
  ) {
    throw new BuldozError(
      "apply(): the function returned a promise; apply functions are synchronous (12 § A4)",
      origin,
      "fe.unsupported",
    );
  }
}

// ---------------------------------------------------------------------------- known values

function resolveAll(inputs: Json): Json {
  const one = (value: Json): Json => {
    if (value instanceof Output) {
      if (value._inputs !== null) return walk(value._inputs);
      if (value._known) return value._value;
      const [known, plain] = resolveKnown(value._value);
      return known ? plain : UNKNOWN;
    }
    return value;
  };
  const walk = (value: Json): Json => {
    if (Array.isArray(value)) {
      const out = [];
      for (const v of value) {
        const item = one(v);
        if (item === UNKNOWN) return UNKNOWN;
        out.push(item);
      }
      return out;
    }
    if (
      value !== null && typeof value === "object" && !(value instanceof Output) &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      const out: Record<string, Json> = {};
      for (const [k, v] of Object.entries(value)) {
        const item = one(v);
        if (item === UNKNOWN) return UNKNOWN;
        out[k] = item;
      }
      return out;
    }
    return one(value);
  };
  return walk(inputs);
}

/** [known?, value] of an IR value, asking the engine for references. */
export function resolveKnown(ir: Json): [boolean, Json] {
  if (Array.isArray(ir)) {
    const parts = ir.map(resolveKnown);
    return [parts.every(([k]) => k), parts.map(([, v]) => v)];
  }
  if (ir === null || typeof ir !== "object") return [true, ir];
  const tag = ir.$t;
  if (tag === undefined) {
    const out: Record<string, Json> = {};
    let known = true;
    for (const [k, v] of Object.entries(ir)) {
      const [kk, vv] = resolveKnown(v);
      known &&= kk;
      out[k] = vv;
    }
    return [known, out];
  }
  if (tag === "lit") return [true, ir.v];
  if (tag === "fn") return callValue(ir, "apply()", resolveKnown); // 20: its arguments known at plan → the `fn:` lookup
  if (tag === "ref") return resolveRef(ir.address, [...ir.path]);
  if (tag === "interp") {
    let text = "";
    for (const part of ir.parts) {
      const [known, value] = typeof part === "string" ? [true, part] : resolveKnown(part);
      if (!known) return [false, null];
      text += typeof value === "string" ? value : jsonText(value); // 01: json.dumps spacing
    }
    return [true, text];
  }
  return [false, null]; // cel, secret, nonsensitive, autoname: not here
}

function hasTag(value: Json): boolean {
  if (Array.isArray(value)) return value.some(hasTag);
  if (value !== null && typeof value === "object") return "$t" in value || Object.values(value).some(hasTag);
  return false;
}

function resolveRef(address: string, path: Json[]): [boolean, Json] {
  const state = program();
  const cacheKey = JSON.stringify([address, path]);
  const cached = state.knownCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const resource = state.resources.get(address);
  if (resource === undefined) return [false, null];
  if (path.length) { // 12 § A9: a later set/add of this path is fe.changed_after_read
    if (!state.reads.has(address)) state.reads.set(address, []);
    state.reads.get(address)!.push([...path]);
  }
  if (path.length) { // a property this program set literally is known without asking anyone
    let node: Json = resource.node.properties ?? {};
    let found = true;
    for (const part of path) {
      if (
        node !== null && typeof node === "object" && !Array.isArray(node) && !("$t" in node) && part in node
      ) {
        node = node[part];
      } else if (Array.isArray(node) && typeof part === "number" && part < node.length) {
        node = node[part];
      } else {
        found = false;
        break;
      }
    }
    if (found && !hasTag(node)) {
      state.knownCache.set(cacheKey, [true, node]);
      return [true, node];
    }
  }
  const answer = askEngine(address, path, resource.node);
  state.knownCache.set(cacheKey, answer);
  return answer;
}

/** 06 `known`: `{address, path, node}`, node = the IR node so far. */
function askEngine(address: string, path: Json[], node: Json): [boolean, Json] {
  const answer = call("known", { address, path, node: stripPrivate(node) });
  if (answer === null || typeof answer !== "object" || !("value" in answer)) return [false, null];
  program().knownReads.push({ address, path, value_hash: digest(answer.value) });
  return [true, answer.value];
}

// ---------------------------------------------------------------------------- tracing

function trace(fn: (value: Json) => Json, inputs: Json, sensitiveIn: boolean, origin: Json): Output<Json> {
  const unknown: Output<Json>[] = [];
  let secretText = false;
  const placeholder = (value: Json): Json => {
    if (value instanceof Output) {
      if (value._inputs !== null) return materialize(value._inputs);
      if (value._known) {
        secretText ||= anySensitive(value);
        return value._value;
      }
      const [known, plain] = resolveKnown(value._value);
      if (known) {
        secretText ||= value._sensitive;
        return plain;
      }
      unknown.push(value);
      return value._token();
    }
    return value;
  };
  const materialize = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(placeholder);
    if (
      value !== null && typeof value === "object" && !(value instanceof Output) &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, placeholder(v)]));
    }
    return placeholder(value);
  };
  const args = materialize(inputs);
  let result: Json;
  try {
    result = fn(args);
  } catch (error) {
    if (error instanceof BuldozError) throw error;
    throw new BuldozError(
      `apply(): the function failed on a value unknown at synth (${(error as Error)?.name}: ${
        (error as Error)?.message
      }); it inspects the value instead of only building text or structure — ${HINT}`,
      origin,
      "fe.apply_inspected",
    );
  }
  refuseAsync(result, origin);
  const marks: Marks = [];
  let ir: Json;
  try {
    ir = toIR(result, ["apply"], marks);
  } catch (error) {
    if (!(error instanceof BuldozError)) throw error;
    throw new BuldozError(`apply(): ${error.bare} — ${HINT}`, origin, "fe.apply_inspected");
  }
  for (const out of unknown) { // every unknown input must reach the result intact
    if (!pieces(out._value).every((p) => contains(ir, p))) {
      throw new BuldozError(
        "apply(): the function inspected a value unknown at synth (its result does not carry it intact: " +
          `compared, measured, parsed or dropped) — ${HINT}`,
        origin,
        "fe.apply_inspected",
      );
    }
  }
  const sensitive = sensitiveIn || marks.length > 0;
  secretText ||= marks.some(([, literal]) => literal);
  if (!hasTag(ir)) return new Output(ir, { known: true, sensitive });
  return new Output(ir, { known: false, sensitive, secretText: sensitive && secretText });
}

function pieces(value: Json): Json[] {
  const ir = stripPrivate(value);
  if (ir && typeof ir === "object" && ir.$t === "interp") {
    const parts = ir.parts.filter((p: Json) => typeof p !== "string");
    return parts.length ? parts : [ir];
  }
  return [ir];
}

function same(a: Json, b: Json): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function contains(haystack: Json, needle: Json): boolean {
  if (same(haystack, needle)) return true;
  if (Array.isArray(haystack)) return haystack.some((v) => contains(v, needle));
  if (haystack !== null && typeof haystack === "object") {
    return Object.values(haystack).some((v) => contains(v, needle));
  }
  return false;
}
