/**
 * A small schema-driven protocol buffers codec (proto3 wire format) for the
 * messages the worker host serves: buldoz.v1, the tfplugin6 RPC it answers,
 * gRPC health and go-plugin's services. Hand-written so the host takes no
 * dependency (and no permission) beyond Deno itself.
 *
 * A message schema maps field names to `[number, type]` (`repeated` as a third
 * element). Decoded messages carry every field: scalars default to `""`, `0`,
 * `false` or an empty `Uint8Array`, repeated fields to `[]`, maps to `{}`, and
 * message fields to `undefined` when absent (`oneof` members are plain message
 * or scalar fields: the one set is the one present). Encoding skips default
 * scalars (proto3) and writes every message field that is not `undefined`,
 * so an empty message member of a `oneof` (`Done {}`) is still sent.
 * 64-bit integers are JavaScript numbers (exact up to 2^53).
 */

export type Scalar =
  | "string"
  | "bytes"
  | "bool"
  | "int32"
  | "int64"
  | "uint32"
  | "uint64"
  | "enum"
  | "double";

/** `[key type, value type]` of a `map<…>` field. */
export interface MapType {
  map: [Scalar, Scalar | Schema];
}

export type FieldType = Scalar | Schema | MapType;
export type Field = readonly [number, FieldType] | readonly [number, FieldType, "repeated"];

export interface Schema {
  readonly [name: string]: Field;
}

// deno-lint-ignore no-explicit-any
export type Message = Record<string, any>;

const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const FIXED32 = 5;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: false });

function isMap(type: FieldType): type is MapType {
  return typeof type === "object" && "map" in type && Array.isArray((type as MapType).map);
}

function isScalar(type: FieldType): type is Scalar {
  return typeof type === "string";
}

function defaultOf(type: FieldType, repeated: boolean): unknown {
  if (repeated) return [];
  if (isMap(type)) return {};
  if (!isScalar(type)) return undefined;
  switch (type) {
    case "string":
      return "";
    case "bytes":
      return new Uint8Array(0);
    case "bool":
      return false;
    default:
      return 0;
  }
}

// --------------------------------------------------------------------------- encoding

class Writer {
  #chunks: Uint8Array[] = [];
  #size = 0;

  bytes(data: Uint8Array): void {
    this.#chunks.push(data);
    this.#size += data.length;
  }

  varint(value: number | bigint): void {
    let v = typeof value === "bigint" ? BigInt.asUintN(64, value) : value;
    if (typeof v === "number" && (v < 0 || !Number.isSafeInteger(v))) {
      v = BigInt.asUintN(64, BigInt(Math.trunc(v)));
    }
    const out: number[] = [];
    if (typeof v === "number") {
      while (v > 0x7f) {
        out.push((v % 128) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v);
    } else {
      while (v > 0x7fn) {
        out.push(Number(v & 0x7fn) | 0x80);
        v >>= 7n;
      }
      out.push(Number(v));
    }
    this.bytes(Uint8Array.from(out));
  }

  tag(no: number, wire: number): void {
    this.varint(no * 8 + wire);
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.#size);
    let at = 0;
    for (const chunk of this.#chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}

function isDefault(type: Scalar, value: unknown): boolean {
  switch (type) {
    case "string":
      return value === "" || value === undefined || value === null;
    case "bytes":
      return value === undefined || value === null || (value as Uint8Array).length === 0;
    case "bool":
      return !value;
    default:
      return value === 0 || value === undefined || value === null;
  }
}

function writeScalar(w: Writer, no: number, type: Scalar, value: unknown): void {
  switch (type) {
    case "string": {
      const data = utf8.encode(String(value));
      w.tag(no, LENGTH);
      w.varint(data.length);
      w.bytes(data);
      return;
    }
    case "bytes": {
      const data = value as Uint8Array;
      w.tag(no, LENGTH);
      w.varint(data.length);
      w.bytes(data);
      return;
    }
    case "double": {
      const data = new Uint8Array(8);
      new DataView(data.buffer).setFloat64(0, Number(value), true);
      w.tag(no, FIXED64);
      w.bytes(data);
      return;
    }
    case "bool":
      w.tag(no, VARINT);
      w.varint(value ? 1 : 0);
      return;
    default:
      w.tag(no, VARINT);
      w.varint(value as number);
  }
}

function writeField(w: Writer, no: number, type: FieldType, value: unknown): void {
  if (isScalar(type)) {
    writeScalar(w, no, type, value);
    return;
  }
  const data = encode(type as Schema, value as Message);
  w.tag(no, LENGTH);
  w.varint(data.length);
  w.bytes(data);
}

/** The wire bytes of `message` (fields not in `schema` are ignored). */
export function encode(schema: Schema, message: Message): Uint8Array {
  const w = new Writer();
  const fields = Object.entries(schema).sort((a, b) => a[1][0] - b[1][0]);
  for (const [name, field] of fields) {
    const [no, type, repeated] = field as readonly [number, FieldType, string?];
    const value = message[name];
    if (value === undefined || value === null) continue;
    if (isMap(type)) {
      const [keyType, valueType] = type.map;
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (item === undefined) continue;
        const entry = new Writer();
        writeField(entry, 1, keyType, keyType === "string" ? key : Number(key));
        writeField(entry, 2, valueType, item);
        const data = entry.finish();
        w.tag(no, LENGTH);
        w.varint(data.length);
        w.bytes(data);
      }
    } else if (repeated) {
      for (const item of value as unknown[]) writeField(w, no, type, item);
    } else if (isScalar(type)) {
      if (!isDefault(type, value)) writeScalar(w, no, type, value);
    } else {
      writeField(w, no, type, value);
    }
  }
  return w.finish();
}

// --------------------------------------------------------------------------- decoding

export class DecodeError extends Error {
  constructor(message: string) {
    super(`protobuf: ${message}`);
    this.name = "DecodeError";
  }
}

class Reader {
  at = 0;
  constructor(readonly data: Uint8Array) {}

  get done(): boolean {
    return this.at >= this.data.length;
  }

  varint(): bigint {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (this.at >= this.data.length) throw new DecodeError("truncated varint");
      const byte = this.data[this.at++];
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return result;
    }
    throw new DecodeError("varint too long");
  }

  take(n: number): Uint8Array {
    if (n < 0 || this.at + n > this.data.length) throw new DecodeError("truncated field");
    const out = this.data.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  skip(wire: number): void {
    if (wire === VARINT) this.varint();
    else if (wire === FIXED64) this.take(8);
    else if (wire === LENGTH) this.take(Number(this.varint()));
    else if (wire === FIXED32) this.take(4);
    else throw new DecodeError(`unsupported wire type ${wire}`);
  }
}

function fromVarint(type: Scalar, raw: bigint): unknown {
  switch (type) {
    case "bool":
      return raw !== 0n;
    case "int32":
    case "enum":
      return Number(BigInt.asIntN(32, raw));
    case "int64":
      return Number(BigInt.asIntN(64, raw));
    case "uint32":
      return Number(BigInt.asUintN(32, raw));
    default:
      return Number(BigInt.asUintN(64, raw));
  }
}

function readScalar(r: Reader, type: Scalar, wire: number): unknown {
  switch (type) {
    case "string":
      return fromUtf8.decode(r.take(Number(r.varint())));
    case "bytes":
      return r.take(Number(r.varint())).slice();
    case "double": {
      const data = r.take(8);
      return new DataView(data.buffer, data.byteOffset, 8).getFloat64(0, true);
    }
    default:
      if (wire !== VARINT) throw new DecodeError(`wire type ${wire} for a ${type}`);
      return fromVarint(type, r.varint());
  }
}

function readValue(r: Reader, type: FieldType, wire: number): unknown {
  if (isScalar(type)) return readScalar(r, type, wire);
  if (wire !== LENGTH) throw new DecodeError(`wire type ${wire} for a message`);
  return decode(type as Schema, r.take(Number(r.varint())));
}

/** `data` decoded as `schema` (unknown fields skipped). */
export function decode(schema: Schema, data: Uint8Array): Message {
  const byNumber = new Map<number, [string, FieldType, boolean]>();
  const out: Message = {};
  for (const [name, field] of Object.entries(schema)) {
    const [no, type, repeated] = field as readonly [number, FieldType, string?];
    byNumber.set(no, [name, type, repeated === "repeated"]);
    out[name] = defaultOf(type, repeated === "repeated");
  }
  const r = new Reader(data);
  while (!r.done) {
    const key = Number(r.varint());
    const no = Math.floor(key / 8);
    const wire = key & 7;
    const field = byNumber.get(no);
    if (field === undefined) {
      r.skip(wire);
      continue;
    }
    const [name, type, repeated] = field;
    if (isMap(type)) {
      const entry = new Reader(r.take(Number(r.varint())));
      const [keyType, valueType] = type.map;
      let k: unknown = defaultOf(keyType, false);
      let v: unknown = defaultOf(valueType, false);
      while (!entry.done) {
        const ek = Number(entry.varint());
        if (ek >> 3 === 1) k = readValue(entry, keyType, ek & 7);
        else if (ek >> 3 === 2) v = readValue(entry, valueType, ek & 7);
        else entry.skip(ek & 7);
      }
      out[name][String(k)] = v ?? decode(valueType as Schema, new Uint8Array(0));
    } else if (repeated) {
      if (isScalar(type) && wire === LENGTH && type !== "string" && type !== "bytes") {
        const packed = new Reader(r.take(Number(r.varint()))); // packed numeric values
        while (!packed.done) out[name].push(readScalar(packed, type, type === "double" ? FIXED64 : VARINT));
      } else {
        out[name].push(readValue(r, type, wire));
      }
    } else {
      out[name] = readValue(r, type, wire);
    }
  }
  return out;
}
