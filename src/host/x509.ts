/**
 * The worker's AutoMTLS certificate (engine spec 05 § Wire protocol): a
 * self-signed ECDSA P-256 certificate, CN and DNS name `localhost`, client and
 * server extended key usage — what buldoz-python's `goplugin.generate_cert`
 * makes (go-plugin's `mtls.go` shape, on P-256: gRPC's TLS stack refuses
 * go-plugin's P-521). Built by hand in DER: neither Deno nor node:crypto
 * creates certificates, and the worker takes no dependency for it.
 */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";

// --------------------------------------------------------------------------- DER

function length(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function tlv(tag: number, ...content: Uint8Array[]): Uint8Array {
  const body = concat(content);
  return concat([Uint8Array.of(tag), length(body.length), body]);
}

const sequence = (...items: Uint8Array[]): Uint8Array => tlv(0x30, ...items);
const set = (...items: Uint8Array[]): Uint8Array => tlv(0x31, ...items);
const utf8 = (text: string): Uint8Array => tlv(0x0c, new TextEncoder().encode(text));
const boolean = (value: boolean): Uint8Array => tlv(0x01, Uint8Array.of(value ? 0xff : 0));
const octets = (bytes: Uint8Array): Uint8Array => tlv(0x04, bytes);
const explicit = (n: number, item: Uint8Array): Uint8Array => tlv(0xa0 | n, item);

function integer(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const body = bytes.subarray(start);
  return tlv(0x02, body[0] & 0x80 ? concat([Uint8Array.of(0), body]) : body);
}

function oid(dotted: string): Uint8Array {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const out = [a * 40 + b];
  for (const arc of rest) {
    const chunk: number[] = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Uint8Array.from(out));
}

function bitString(bytes: Uint8Array, unused = 0): Uint8Array {
  return tlv(0x03, Uint8Array.of(unused), bytes);
}

/** GeneralizedTime, valid for any year (UTCTime stops at 2049). */
function time(date: Date): Uint8Array {
  const text = date.toISOString().replace(/[-:T]/g, "").replace(/\.\d+Z$/, "Z");
  return tlv(0x18, new TextEncoder().encode(text));
}

function extension(id: string, critical: boolean, value: Uint8Array): Uint8Array {
  return sequence(oid(id), ...(critical ? [boolean(true)] : []), octets(value));
}

// --------------------------------------------------------------------------- the certificate

const ECDSA_SHA256 = "1.2.840.10045.4.3.2";
const COMMON_NAME = "2.5.4.3";
const ORGANIZATION = "2.5.4.10";
const SUBJECT_ALT_NAME = "2.5.29.17";
const BASIC_CONSTRAINTS = "2.5.29.19";
const KEY_USAGE = "2.5.29.15";
const EXT_KEY_USAGE = "2.5.29.37";
const CLIENT_AUTH = "1.3.6.1.5.5.7.3.2";
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
/** go-plugin's validity: 262980 hours (≈ 30 years). */
const VALID_HOURS = 262980;

export interface Certificate {
  /** PEM of the certificate. */
  cert: string;
  /** PEM of its private key (PKCS #8). */
  key: string;
  /** DER of the certificate. */
  der: Uint8Array;
}

function pem(label: string, der: Uint8Array): string {
  const b64 = base64(der);
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** A fresh self-signed certificate for the worker's gRPC server (module doc). */
export function generateCertificate(now: Date = new Date()): Certificate {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
  const algorithm = sequence(oid(ECDSA_SHA256));
  const name = sequence(
    set(sequence(oid(COMMON_NAME), utf8("localhost"))),
    set(sequence(oid(ORGANIZATION), utf8("HashiCorp"))),
  );
  const serial = new Uint8Array(randomBytes(16));
  serial[0] &= 0x7f; // a positive serial
  // keyUsage: digitalSignature, keyEncipherment, keyAgreement, keyCertSign (bits 0, 2, 4, 5)
  const keyUsage = bitString(Uint8Array.of(0b10101100), 2);
  const extensions = sequence(
    extension(SUBJECT_ALT_NAME, false, sequence(tlv(0x82, new TextEncoder().encode("localhost")))),
    extension(BASIC_CONSTRAINTS, true, sequence(boolean(true))),
    extension(KEY_USAGE, true, keyUsage),
    extension(EXT_KEY_USAGE, false, sequence(oid(CLIENT_AUTH), oid(SERVER_AUTH))),
  );
  const tbs = sequence(
    explicit(0, integer(Uint8Array.of(2))), // v3
    integer(serial),
    algorithm,
    name,
    sequence(time(new Date(now.getTime() - 30_000)), time(new Date(now.getTime() + VALID_HOURS * 3600_000))),
    name,
    spki,
    explicit(3, extensions),
  );
  const signature = new Uint8Array(sign("sha256", tbs, privateKey)); // DER ECDSA-Sig-Value
  const der = sequence(tbs, algorithm, bitString(signature));
  return {
    cert: pem("CERTIFICATE", der),
    key: String(privateKey.export({ format: "pem", type: "pkcs8" })),
    der,
  };
}

/** Go's `base64.RawStdEncoding` of the DER: the handshake line's last field. */
export function rawBase64(der: Uint8Array): string {
  return base64(der).replace(/=+$/, "");
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
}
