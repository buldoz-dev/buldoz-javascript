/**
 * The worker host's own codecs: the protocol buffers subset (src/host/protobuf.ts), the AutoMTLS
 * certificate (src/host/x509.ts) and the action tags' line format (src/host/tags.ts).
 */
import { createPrivateKey, X509Certificate } from "node:crypto";
import { canonicalize } from "../src/jcs.ts";
import { decode, encode, type Schema } from "../src/host/protobuf.ts";
import { generateCertificate, rawBase64 } from "../src/host/x509.ts";
import { actionTag, ActionTags } from "../src/host/tags.ts";

function expect(actual: unknown, wanted: unknown): void {
  const text = (v: unknown) =>
    canonicalize(JSON.parse(JSON.stringify(v, (_k, x) => x instanceof Uint8Array ? [...x] : x)));
  if (text(actual) !== text(wanted)) throw new Error(`got ${text(actual)}, want ${text(wanted)}`);
}

const Inner: Schema = { name: [1, "string"], n: [2, "int64"] };
const Outer: Schema = {
  id: [1, "uint32"],
  delta: [2, "int32"],
  flag: [3, "bool"],
  data: [4, "bytes"],
  inner: [5, Inner],
  items: [6, Inner, "repeated"],
  labels: [7, { map: ["string", "string"] }],
  rates: [8, { map: ["string", "double"] }],
  tags: [9, "string", "repeated"],
  counts: [10, "uint32", "repeated"],
  empty: [11, {}],
};

Deno.test("protobuf: a round trip keeps every field kind; defaults are not written", () => {
  const message = {
    id: 300,
    delta: -2,
    flag: true,
    data: Uint8Array.of(1, 2, 255),
    inner: { name: "é", n: 2 ** 40 },
    items: [{ name: "a", n: 0 }, { name: "", n: -1 }],
    labels: { "buldoz:stack": "dev", k: "" },
    rates: { "ec2:mutate": 5.5 },
    tags: ["x", "y"],
    counts: [1, 2, 3],
    empty: {},
  };
  expect(decode(Outer, encode(Outer, message)), message);
  expect(encode(Outer, { id: 0, delta: 0, flag: false, tags: [] }).length, 0);
  // an empty message member is still written (a oneof's Done {}); an absent one reads as undefined
  expect([...encode(Outer, { empty: {} })], [0x5a, 0]);
  if (decode(Outer, new Uint8Array(0)).inner !== undefined) throw new Error("an absent message is undefined");
});

Deno.test("protobuf: unknown fields are skipped, packed repeated numbers read", () => {
  const known: Schema = { id: [1, "uint32"], counts: [10, "uint32", "repeated"] };
  const wide = encode(Outer, { id: 7, inner: { name: "skip me" }, rates: { a: 1 }, counts: [4, 5] });
  expect(decode(known, wide), { id: 7, counts: [4, 5] });
  // proto3 writes repeated numbers packed: field 10, length 2, values 4 and 5
  expect(decode(known, Uint8Array.of(0x52, 2, 4, 5)), { id: 0, counts: [4, 5] });
});

Deno.test("x509: a self-signed P-256 certificate for localhost (go-plugin's shape)", () => {
  const { cert, der, key } = generateCertificate(new Date("2026-12-22T10:00:00Z"));
  const parsed = new X509Certificate(cert);
  expect(parsed.subject.split("\n").sort(), ["CN=localhost", "O=HashiCorp"]);
  expect(parsed.issuer, parsed.subject);
  expect(parsed.subjectAltName, "DNS:localhost");
  expect(parsed.ca, true);
  expect(parsed.publicKey.asymmetricKeyDetails?.namedCurve, "prime256v1");
  expect(parsed.validFrom.includes("2026"), true);
  expect(parsed.verify(parsed.publicKey), true); // self-signed
  expect(parsed.checkPrivateKey(createPrivateKey(key)), true);
  expect(rawBase64(der).includes("="), false);
  expect(new Uint8Array(parsed.raw), der);
});

Deno.test("action tags: the client token's first 16 safe characters; lines prefixed inside run only", async () => {
  expect(
    ["", "abc", "0123456789abcdef-tail", "a b", "_-Az09"].map(actionTag),
    [null, "abc", "0123456789abcdef", null, "_-Az09"],
  );
  const written: string[] = [];
  const tags = new ActionTags((text) => written.push(text));
  expect(tags.prefix("outside\n"), "outside\n");
  const result = await tags.run("tok-1", async () => {
    await Promise.resolve();
    written.push(tags.prefix("one\ntwo\n"));
    return 7;
  });
  expect([result, written], [7, ["[bdz:tok-1] one\n[bdz:tok-1] two\n", "[bdz:tok-1]\n"]]);
  let thrown = false;
  await tags.run("tok-2", () => Promise.reject(new Error("x"))).catch(() => thrown = true);
  expect([thrown, written.at(-1)], [true, "[bdz:tok-2]\n"]); // the end line on an error too
  await tags.run("", () => Promise.resolve(written.push(tags.prefix("untagged\n"))));
  expect(written.slice(-1), ["untagged\n"]);
});
