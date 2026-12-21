/**
 * `Output`: the JavaScript face of IR refs and known values (12 § A3, § B3).
 *
 * An Output holds an IR value (01 § Values) that is *unknown* at synth
 * (`ref`, `interp`, `cel`, `secret`) or *known* (a literal). Combining:
 *
 * - template literals, `String()`, `+` with a string → a **token** in the
 *   string, turned back into an `interp` when the value becomes IR (`toIR`);
 *   `interpolate` and `concat` build the `interp` directly;
 * - property access → a longer `ref` path (lifting, through a Proxy, as in
 *   Pulumi: `bucket.tags[0].value`);
 * - `Number()`, iteration, `.length` of an unknown Output → `UnknownAtSynth`;
 *   truthiness and `==` cannot be intercepted in JavaScript (an object is
 *   always truthy; `==` compares the token): use `cel()` or `apply()`.
 *   The result of a function call (`b.fn.*`, `<ns>.fn.*`, 20) is the
 *   exception: inspecting it (those four, and indexing) evaluates it through
 *   the lock-backed `fn:` lookup when its arguments are literals.
 *
 * Sensitivity follows the value; `toIR(value, path, marks)` reports every
 * path holding a sensitive part (the resource's `sensitive_paths`).
 *
 * Token format (12 § A3): U+E000 "bdz:" index ":" check U+E001, check = the
 * first 4 bytes of HMAC-SHA256(run_key, index) in hex.
 */
import { BuldozError, UnknownAtSynth } from "./errors.ts";
import { hmacHex } from "./jcs.ts";
import { here } from "./origin.ts";
import { type Json, program } from "./state.ts";

export const START = "";
export const END = "";
const TOKEN = /bdz:(\d+):([0-9a-f]{8})/g;
const BARE = /bdz:\d+:[0-9a-f]{8}/;
const PERCENT = /%EE%80%8[01]|bdz%3A\d+%3A[0-9a-f]{8}/i;
const BASE64_RUN = /[A-Za-z0-9+/_-]{24,}/g;
const JSON_TOKEN = /(?:|\\ue000)bdz:(\d+):([0-9a-f]{8})(?:|\\ue001)/g;

/** `(path, literal)`: the IR at `path` holds a sensitive value; `literal`: its plaintext. */
export type Marks = [Json[], boolean][];

export const RESOURCE = Symbol.for("buldoz.resource");

export function isResource(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as Json)[RESOURCE] !== undefined;
}

function check(index: number): string {
  return hmacHex(program().runKey, String(index)).slice(0, 8);
}

interface OutputInit {
  known: boolean;
  sensitive?: boolean;
  inputs?: Json;
  secretText?: boolean;
}

// The collector of whole-value tokens while `jsonStringify` runs JSON.stringify.
let wholeTokens: Set<number> | null = null;

const LIFT: ProxyHandler<Output<Json>> = {
  get(target, prop, receiver) {
    if (typeof prop === "symbol" || prop in target) return Reflect.get(target, prop, receiver);
    if (prop === "then") return undefined; // an Output is not a promise
    if (prop === "length" && !target._known) return target._inspect(".length").length;
    return target.get(/^\d+$/.test(prop) ? Number(prop) : prop);
  },
};

/** A value from the infrastructure graph (12 § B3). */
export class Output<T = unknown> {
  _value: Json;
  _known: boolean;
  _sensitive: boolean;
  _inputs: Json;
  _secretText: boolean;
  declare readonly __type?: T;
  // Lifted properties (`out.tags[0].value`), through the Proxy; typed loosely (Pulumi's Lifted<T> is future work).
  // deno-lint-ignore no-explicit-any
  [lifted: string]: any;

  constructor(value: Json, init: OutputInit) {
    this._value = value; // an IR value (tagged object) when unknown, a plain value when known
    this._known = init.known;
    this._sensitive = init.sensitive ?? false;
    this._inputs = init.inputs ?? null; // all(): the combined inputs (array or record)
    // An unknown value whose IR embeds the plaintext of a known sensitive value.
    this._secretText = init.secretText ?? false;
    return new Proxy(this, LIFT);
  }

  // ------------------------------------------------------------------ constructors

  static create<V>(value: Input<V>): Output<V> {
    return value instanceof Output ? value as Output<V> : new Output<V>(value, { known: true });
  }

  /** Mark a value sensitive (15 § Sensitivity). */
  static secret<V>(value: Input<V>): Output<V> {
    const out = Output.create(value);
    return new Output<V>(out._value, {
      known: out._known,
      sensitive: true,
      inputs: out._inputs,
      secretText: out._secretText,
    });
  }

  /** Explicit removal of the mark: `{"$t": "nonsensitive"}`, listed in the plan (15). */
  static unsecret<V>(value: Input<V>): Output<V> {
    return new Output<V>({ $t: "nonsensitive", v: toIR(Output.create(value)) }, { known: false });
  }

  static concat(...parts: unknown[]): Output<string> {
    return interp(parts);
  }

  static all(inputs: Json): Output<Json> {
    return all(inputs);
  }

  // ------------------------------------------------------------------ apply

  /** Run `fn` on the value (12 § A4): for real when known at plan, traced otherwise. */
  apply<U>(fn: (value: T) => U): Output<U> {
    return applyHook!(this, fn as (value: Json) => Json) as Output<U>;
  }

  // ------------------------------------------------------------------ lifting

  get(key: string | number): Output<Json> {
    if (this._known) {
      const value = this._value === null || this._value === undefined ? undefined : this._value[key];
      return new Output(value, { known: true, sensitive: this._sensitive });
    }
    const value = this._value;
    if (value && typeof value === "object" && value.$t === "fn") { // 20: a function result, inspected
      const result = this._inspect("indexing");
      return new Output(result === null || result === undefined ? undefined : result[key], { known: true });
    }
    if (value && typeof value === "object" && value.$t === "ref") {
      const name = typeof key === "string" && typeof value._names === "function"
        ? value._names(value.path, key)
        : key;
      return new Output({ ...value, path: [...value.path, name] }, {
        known: false,
        sensitive: this._sensitive,
      });
    }
    throw new BuldozError(
      "only resource attributes can be indexed at synth; use cel() for computed values",
      here(),
      "fe.unknown_at_synth",
    );
  }

  // ------------------------------------------------------------------ strings and numbers

  toString(): string {
    if (this._known) {
      if (this._sensitive) return new Output(textOf(this._value), { known: true, sensitive: true })._token();
      return textOf(this._value);
    }
    return this._token();
  }

  toJSON(): Json {
    if (wholeTokens !== null || !this._known || this._sensitive) {
      const token = this._known
        ? new Output(this._value, { known: true, sensitive: this._sensitive })._token()
        : this._token();
      if (wholeTokens !== null) wholeTokens.add(Number(new RegExp(TOKEN.source).exec(token)![1]));
      return token;
    }
    return this._value;
  }

  [Symbol.toPrimitive](hint: string): Json {
    if (hint === "number") {
      if (this._known && !this._sensitive) return Number(this._value);
      return Number(this._inspect("Number()"));
    }
    if (this._known && !this._sensitive) {
      const v = this._value;
      return hint === "string" || (typeof v === "object" && v !== null) ? textOf(v) : v;
    }
    return this.toString();
  }

  [Symbol.iterator](): Iterator<Json> {
    if (this._known) return (this._value as Iterable<Json>)[Symbol.iterator]();
    return (this._inspect("iteration") as Iterable<Json>)[Symbol.iterator]();
  }

  /** The value of an unknown Output inspected at synth: a function result's (20), else refused. */
  _inspect(what: string): Json {
    const value = this._value;
    if (inspectHook !== null && !this._sensitive && value && typeof value === "object" && value.$t === "fn") {
      return inspectHook(value, what);
    }
    return this._refuse(what);
  }

  _refuse(what: string): never {
    throw new UnknownAtSynth(
      `${what} of a value only known at apply (${describe(this._value)}); use cel() for a lazy expression ` +
        "or apply() (12 § B3)",
      here(),
    );
  }

  _token(): string {
    if (!this._known && this._inputs !== null) {
      throw new BuldozError(
        "all(...) cannot be turned into a string: combine the values with .apply(...) (12 § A4)",
        here(),
        "fe.not_a_string",
      );
    }
    const state = program();
    const index = state.tokens.length;
    state.tokens.push(this);
    return `${START}bdz:${index}:${check(index)}${END}`;
  }

  /** Does this Output's IR hold the plaintext of a sensitive value? */
  _literal(): boolean {
    return this._sensitive && (this._known || this._secretText);
  }
}

/** Pulumi's input type: a plain value or an Output of it. */
export type Input<V> = V | Output<V>;

// functions.ts registers the evaluation of an inspected call here (no import cycle).
let inspectHook: ((node: Json, what: string) => Json) | null = null;
export function setInspect(hook: typeof inspectHook): void {
  inspectHook = hook;
}

// apply.ts registers itself here (no import cycle).
let applyHook: ((output: Output<Json>, fn: (value: Json) => Json) => Output<Json>) | null = null;
export function setApply(hook: typeof applyHook): void {
  applyHook = hook;
}

export function isOutput(value: unknown): value is Output<Json> {
  return value instanceof Output;
}

function describe(value: Json): string {
  if (value && typeof value === "object" && value.$t === "ref") {
    return `${value.address}.${value.path.map(String).join(".") || "<identifier>"}`;
  }
  if (value && typeof value === "object") return `a ${value.$t} expression`;
  return "a computed value";
}

// ---------------------------------------------------------------------------- sensitivity

function tokenOutput(index: string, sum: string): Output<Json> | null {
  const tokens = program().tokens;
  const i = Number(index);
  return i < tokens.length && sum === check(i) ? tokens[i] as Output<Json> : null;
}

export function anySensitive(value: unknown, depth = 0): boolean {
  if (depth > 100) return false;
  if (value instanceof Output) {
    if (value._sensitive) return true;
    if (value._inputs !== null) return anySensitive(value._inputs, depth + 1);
    return value._known && anySensitive(value._value, depth + 1);
  }
  if (typeof value === "string") {
    if (!value.includes(START)) return false;
    for (const match of value.matchAll(TOKEN)) {
      const out = tokenOutput(match[1], match[2]);
      if (out !== null && anySensitive(out, depth + 1)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((v) => anySensitive(v, depth + 1));
  if (isPlainObject(value)) return Object.values(value as object).some((v) => anySensitive(v, depth + 1));
  return false;
}

// ---------------------------------------------------------------------------- JSON text

/**
 * A known non-string value as text inside a string: JSON as the engine
 * writes a non-string `interp` part (01 § Values: `json.dumps` with its
 * default separators `", "` / `": "` and ASCII escapes).
 */
export function jsonText(value: Json): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return asciiJson(value);
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(jsonText).join(", ") + "]";
  if (isPlainObject(value)) {
    return "{" + Object.entries(value).map(([k, v]) => asciiJson(k) + ": " + jsonText(v)).join(", ") + "}";
  }
  throw new BuldozError(`cannot use a ${kindOf(value)} in a string`, here(), "fe.not_a_string");
}

function asciiJson(text: string): string {
  return JSON.stringify(text).replace(
    /[\u007f-￿]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function textOf(value: Json): string {
  return typeof value === "string" ? value : jsonText(value);
}

// ---------------------------------------------------------------------------- strings

function isTagged(ir: Json): boolean {
  return isPlainObject(ir) && "$t" in ir && ir.$t !== "lit";
}

function hasTag(value: Json): boolean {
  if (Array.isArray(value)) return value.some(hasTag);
  if (isPlainObject(value)) return "$t" in value || Object.values(value).some(hasTag);
  return false;
}

function notAString(ir: Json): BuldozError {
  return new BuldozError(
    `${
      isTagged(ir) ? describe(ir) : "a structure"
    } cannot be part of a string: only text and single values can be ` +
      "concatenated; build structures with .apply(...) (12 § A4)",
    here(),
    "fe.not_a_string",
  );
}

function piece(ir: Json): Json {
  if (typeof ir === "string" || isTagged(ir)) return ir;
  if (isPlainObject(ir) && ir.$t === "lit") ir = ir.v;
  if (hasTag(ir)) throw notAString(ir);
  return jsonText(ir);
}

export function interp(parts: unknown[]): Output<string> {
  const flat: Json[] = [];
  const marks: Marks = [];
  for (const part of parts) {
    if (part instanceof Output) {
      if (part._known) {
        if (part._sensitive) marks.push([[], true]);
        flat.push(piece(toIR(part._value, [], marks)));
        continue;
      }
      if (part._inputs !== null) throw notAString({ $t: "all" });
      if (part._sensitive) marks.push([[], part._secretText]);
      const ir = stripPrivate(part._value);
      if (!isTagged(ir)) throw notAString(ir);
      flat.push(ir);
    } else {
      flat.push(piece(toIR(part, [], marks)));
    }
  }
  const merged = mergeParts(flat);
  const sensitive = marks.length > 0;
  const secretText = marks.some(([, literal]) => literal);
  if (merged.every((p) => typeof p === "string")) {
    return new Output(merged.join(""), { known: true, sensitive });
  }
  if (merged.length === 1) return new Output(merged[0], { known: false, sensitive, secretText });
  return new Output({ $t: "interp", parts: merged }, { known: false, sensitive, secretText });
}

function mergeParts(pieces: Json[]): Json[] {
  const merged: Json[] = [];
  for (const p of pieces) {
    const sub = isPlainObject(p) && p.$t === "interp" ? p.parts : [p];
    for (const part of sub) {
      if (typeof part === "string") {
        if (part === "") continue;
        if (merged.length && typeof merged[merged.length - 1] === "string") {
          merged[merged.length - 1] += part;
          continue;
        }
      }
      merged.push(part);
    }
  }
  return merged;
}

function mangled(path: Json[]): BuldozError {
  const where = path.length ? "/" + path.map(String).join("/") : "a value";
  return new BuldozError(
    `mangled token in ${where}: an Output was converted to a string and then altered ` +
      "(case change, slicing, encoding). Use cel() for computed values (12 § A3)",
    here(),
    "fe.mangled_token",
  );
}

export function splitTokens(text: string, path: Json[], marks: Marks | null = null): Json {
  const pieces: Json[] = [];
  let position = 0;
  let single: Json = undefined;
  for (const match of text.matchAll(TOKEN)) {
    const out = tokenOutput(match[1], match[2]);
    if (out === null) throw mangled(path);
    if (match.index! > position) pieces.push(text.slice(position, match.index));
    if (out._sensitive && marks !== null) marks.push([path, out._literal()]);
    if (out._known) {
      pieces.push(piece(toIR(out._value, path, marks)));
    } else {
      const ir = stripPrivate(out._value);
      pieces.push(ir);
      single = ir;
    }
    position = match.index! + match[0].length;
  }
  if (position < text.length) pieces.push(text.slice(position));
  const leftover = pieces.filter((p) => typeof p === "string").join("");
  if (leftover.includes(START) || leftover.includes(END) || BARE.test(leftover)) throw mangled(path);
  if (pieces.length === 1 && single !== undefined && pieces[0] === single) return single;
  const merged = mergeParts(pieces);
  for (const part of merged) if (typeof part !== "string" && !isTagged(part)) throw notAString(part);
  if (merged.every((p) => typeof p === "string")) return merged.join("");
  if (merged.length === 1) return merged[0];
  return { $t: "interp", parts: merged };
}

/** Does `text` carry a token under an encoding (percent or base64)? */
function hiddenToken(text: string): boolean {
  if (PERCENT.test(text)) return true;
  if (text.length < 24) return false;
  for (const run of text.replace(/[\r\n]/g, "").matchAll(BASE64_RUN)) {
    const standard = run[0].replace(/-/g, "+").replace(/_/g, "/");
    for (let shift = 0; shift < 4; shift++) {
      let chunk = standard.slice(shift);
      chunk = chunk.slice(0, Math.floor(chunk.length / 4) * 4);
      let raw: string;
      try {
        raw = atob(chunk);
      } catch {
        continue;
      }
      if (raw.includes("bdz:") && BARE.test(raw)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------- conversion to IR

export function isPlainObject(value: unknown): value is Record<string, Json> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value;
  return (value as object).constructor?.name ?? "object";
}

export function stripPrivate(value: Json): Json {
  if (Array.isArray(value)) return value.map(stripPrivate);
  if (isPlainObject(value)) {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) if (!k.startsWith("_")) out[k] = stripPrivate(v);
    return out;
  }
  return value;
}

/**
 * A JavaScript value (possibly holding Outputs, tokens, resources) as an IR
 * value (01 § Values). `marks` collects `(path, literal)` for every
 * sensitive part met.
 */
export function toIR(value: unknown, path: Json[] = [], marks: Marks | null = null): Json {
  if (value instanceof Output) {
    if (value._sensitive && marks !== null) marks.push([path, value._literal()]);
    if (value._inputs !== null) return toIR(value._inputs, path, marks);
    if (value._known) return toIR(value._value, path, marks);
    return stripPrivate(value._value);
  }
  if (isResource(value)) return stripPrivate((value as Json)[RESOURCE].ref([]));
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new BuldozError(`${value} is not a JSON number`, here(), "fe.invalid_value");
    }
    return value;
  }
  if (typeof value === "string") {
    if (value.includes(START) || value.includes(END) || BARE.test(value)) {
      return splitTokens(value, path, marks);
    }
    if (program().tokens.length && hiddenToken(value)) throw mangled(path);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, i) => toIR(item, [...path, i], marks));
  if (value instanceof Set) {
    throw new BuldozError(
      `unordered collection at /${path.map(String).join("/")}: use an array (sorted) — set iteration order ` +
        "says nothing about the resource (12 § B10)",
      here(),
      "fe.unordered_collection",
    );
  }
  if (isPlainObject(value)) {
    const out: Record<string, Json> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (key.includes(START) || key.includes(END) || BARE.test(key)) {
        throw new BuldozError(
          "a value known only at apply cannot be a map key (12 § A3)",
          here(),
          "fe.token_in_map_key",
        );
      }
      out[key] = toIR(item, [...path, key], marks);
    }
    return "$t" in out ? { $t: "lit", v: out } : out;
  }
  throw new BuldozError(`cannot use a ${kindOf(value)} as a property value`, here(), "fe.invalid_value");
}

// ---------------------------------------------------------------------------- public helpers

/** `Output.all`: `all([a, b]).apply(([a, b]) => …)` or `all({a, b}).apply(({a, b}) => …)`. */
export function all(inputs: Json): Output<Json> {
  const values: Json[] = Array.isArray(inputs) ? inputs : Object.values(inputs);
  const known = values.every((v) => !(v instanceof Output) || v._known);
  const sensitive = anySensitive(inputs);
  if (known) {
    const plain = Array.isArray(inputs)
      ? inputs.map((v) => v instanceof Output ? v._value : v)
      : Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v instanceof Output ? v._value : v]));
    return new Output(plain, { known: true, sensitive, inputs });
  }
  return new Output(null, { known: false, sensitive, inputs });
}

export function output<V>(value: Input<V>): Output<V> {
  return Output.create(value);
}

export function secret<V>(value: Input<V>): Output<V> {
  return Output.secret(value);
}

export function unsecret<V>(value: Input<V>): Output<V> {
  return Output.unsecret(value);
}

export const nonsensitive = unsecret;

export function concat(...parts: unknown[]): Output<string> {
  return interp(parts);
}

/** Tagged template: `` interpolate`https://${bucket.domainName}/x` `` → an `interp`. */
export function interpolate(strings: TemplateStringsArray, ...values: unknown[]): Output<string> {
  const parts: unknown[] = [];
  strings.forEach((text, i) => {
    parts.push(text);
    if (i < values.length) parts.push(values[i]);
  });
  return interp(parts);
}

/** A lazy CEL expression evaluated by the engine (01 § Values); sensitive when any binding is. */
export function cel(src: string, env: Record<string, unknown> = {}): Output<Json> {
  const marks: Marks = [];
  const irEnv: Record<string, Json> = {};
  for (const [k, v] of Object.entries(env)) irEnv[k] = toIR(v, ["cel", k], marks);
  return new Output({ $t: "cel", src, env: irEnv }, {
    known: false,
    sensitive: marks.length > 0,
    secretText: marks.some(([, literal]) => literal),
  });
}

/** A reference to a secret, resolved at apply, never stored (01 § Secret refs). */
export function secretRef(ref: string): Output<string> {
  return new Output({ $t: "secret", ref }, { known: false, sensitive: true });
}

// ---------------------------------------------------------------------------- jsonStringify

function celLiteral(text: string): string {
  let out = "";
  for (const c of text) {
    if (c === "\\") out += "\\\\";
    else if (c === "'") out += "\\'";
    else if (c.charCodeAt(0) < 0x20) out += "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0");
    else out += c;
  }
  return "'" + out + "'";
}

const JSON_ESCAPES = "{" +
  ["\\", '"', ...Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(i))]
    .map((c) => `${celLiteral(c)}: ${celLiteral(JSON.stringify(c).slice(1, -1))}`).join(", ") +
  "}";
// CEL (standard library + the `strings` extension the engine enables), as the Python front-end writes it.
export const CEL_JSON_ESCAPE =
  `string(v).split('').map(c, c in ${JSON_ESCAPES} ? ${JSON_ESCAPES}[c] : c).join('')`;
export const CEL_JSON_VALUE = `type(v) == string ? '"' + ${CEL_JSON_ESCAPE} + '"' : ` +
  "type(v) == null_type ? 'null' : " +
  "type(v) == bool || type(v) == int || type(v) == uint || type(v) == double ? string(v) : " +
  "v.json_dumps_takes_only_strings_numbers_booleans_and_null";

/**
 * `JSON.stringify` where Outputs are JSON-encoded when known; an unknown one
 * becomes a `cel` part that JSON-encodes its value at apply, so the text
 * stays valid JSON whatever the value holds (Pulumi's `jsonStringify`).
 */
export function jsonStringify(obj: unknown, space?: string | number): Output<string> {
  wholeTokens = new Set();
  let text: string;
  const whole = wholeTokens;
  try {
    text = JSON.stringify(obj, null, space);
  } catch (error) {
    throw new BuldozError(`jsonStringify: ${(error as Error).message}`, here(), "fe.invalid_value");
  } finally {
    wholeTokens = null;
  }
  return fromText(encodeJsonTokens(text, whole));
}

function encodeJsonTokens(text: string, whole: Set<number>): string {
  let out = "";
  let position = 0;
  for (const match of text.matchAll(JSON_TOKEN)) {
    const source = tokenOutput(match[1], match[2]);
    if (source === null) throw mangled(["jsonStringify"]);
    let start = match.index!;
    let end = start + match[0].length;
    const isWhole = whole.has(Number(match[1])) && text[start - 1] === '"' && text[end] === '"';
    if (isWhole) {
      start -= 1;
      end += 1;
    }
    out += text.slice(position, start) + jsonEncoded(source, isWhole)._token();
    position = end;
  }
  return out + text.slice(position);
}

function jsonEncoded(source: Output<Json>, whole: boolean): Output<Json> {
  if (source._known) {
    const value = toIR(source);
    if (hasTag(value)) {
      throw new BuldozError(
        "jsonStringify: a known structure holding values unknown at synth; pass the unknown values directly",
        here(),
        "fe.not_a_string",
      );
    }
    const encoded = JSON.stringify(value);
    return new Output(whole ? encoded : typeof value === "string" ? encoded.slice(1, -1) : encoded, {
      known: true,
      sensitive: anySensitive(source),
    });
  }
  if (source._inputs !== null) throw notAString({ $t: "all" });
  const ir = stripPrivate(source._value);
  if (!isTagged(ir)) throw notAString(ir);
  return new Output({ $t: "cel", src: whole ? CEL_JSON_VALUE : CEL_JSON_ESCAPE, env: { v: ir } }, {
    known: false,
    sensitive: source._sensitive,
    secretText: source._secretText,
  });
}

export function fromText(text: string): Output<string> {
  if (!text.includes(START) && !text.includes(END) && !BARE.test(text)) {
    return new Output(text, { known: true });
  }
  const marks: Marks = [];
  const ir = splitTokens(text, [], marks);
  if (typeof ir === "string") return new Output(ir, { known: true, sensitive: marks.length > 0 });
  return new Output(ir, {
    known: false,
    sensitive: marks.length > 0,
    secretText: marks.some(([, literal]) => literal),
  });
}
