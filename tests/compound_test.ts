/**
 * Compound properties (12 § A9, § C2): the JavaScript surface around the
 * language-neutral `compound-*` cases — method spelling, handles that are
 * not resources, sensitivity, scalar items. Each test synthesizes a small
 * program in the real sandbox (tests/host.ts).
 */
import { type Json, REPO, synth } from "./host.ts";

const FAKE_BUNDLE = `${REPO}/vendor/buldoz/docs/specs/m0/fake-registry`;
const manifest = JSON.parse(Deno.readTextFileSync(`${FAKE_BUNDLE}/manifest.json`));
const INPUT = {
  hello: {
    stack: "demo",
    project: "shop",
    config: { "fake:account": "000000000001", "fake:region": "eu-west-3" },
  },
  mode: "strict",
  registries: { fake: { root: manifest.root, path: FAKE_BUNDLE } },
};

async function run(body: string) {
  const dir = await Deno.makeTempDir({ dir: `${REPO}/tests/programs`, prefix: ".compound-" });
  try {
    await Deno.writeTextFile(
      `${dir}/main.ts`,
      `import * as b from "@buldoz-dev/buldoz";\nconst { fake } = b.providers;\n${body}\n`,
    );
    return await synth(`${dir}/main.ts`, INPUT);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function node(ir: Json, address: string): Json {
  return ir.resources.find((n: Json) => n.address === address);
}

function expect(actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}`);
  }
}

async function expectError(body: string, code: string, line?: number) {
  const result = await run(body);
  if (!result.error) throw new Error(`expected ${code}, got an IR`);
  expect(result.error.code, code);
  if (line !== undefined) expect(result.error.origin?.line, line);
}

Deno.test("a handle is not a resource (fe.not_a_resource)", async () => {
  const head =
    `const c = new fake.Composite("b", { name: "b-1" });\nconst enc = c.setEncryption({ algorithm: "KMS" });\n`;
  await expectError(head + "b.addressOf(enc);", "fe.not_a_resource", 5);
  await expectError(head + "enc.address;", "fe.not_a_resource", 5);
  await expectError(head + 'new fake.Parent("p", { name: "p" }, { parent: enc });', "fe.not_a_resource", 5);
  await expectError(
    head + 'new fake.Parent("p", { name: "p" }, { providers: [enc] });',
    "fe.not_a_resource",
    5,
  );
  await expectError(head + "enc.nope;", "fe.unknown_property", 5);
});

Deno.test("handle values: refs into the parent, a rule's id is its Id", async () => {
  const result = await run(`
const c = new fake.Composite("b", { name: "b-1" });
const rule = c.addLifecycleRule({ id: "r", status: "Enabled" });
new fake.Parent("p", { description: \`id=\${rule.id}\` });
new fake.Parent("q", { description: rule.Status });
`);
  expect(node(result.ir, "p").properties.Description, {
    $t: "interp",
    parts: ["id=", { $t: "ref", address: "b", path: ["LifecycleConfiguration", "Rules", 0, "Id"] }],
  });
  expect(node(result.ir, "q").properties.Description.path, ["LifecycleConfiguration", "Rules", 0, "Status"]);
});

Deno.test("secrets given to methods mark their paths, list index included", async () => {
  const result = await run(`
const c = new fake.Composite("b", { name: "b-1", lifecycleConfiguration: { rules: [{ id: "a", status: "Enabled" }] } });
c.setEncryption({ algorithm: "KMS", keyId: b.secret("k") });
c.addLifecycleRule({ id: b.secret("hidden"), status: "Enabled" });
`);
  expect(node(result.ir, "b").sensitive_paths, [["Encryption", "KeyId"], [
    "LifecycleConfiguration",
    "Rules",
    1,
    "Id",
  ]]);
});

Deno.test("values are checked at the call", async () => {
  const head = `const c = new fake.Composite("b", { name: "b-1" });\n`;
  await expectError(head + 'c.setEncryption({ algorithm: "DES" });', "fe.invalid_value", 4);
  await expectError(head + 'c.setEncryption({ cipher: "x" });', "fe.unknown_property", 4);
  await expectError(head + 'c.addLifecycleRule({ id: "x" });', "fe.missing_required", 4);
  await expectError(head + 'c.setEncryption("KMS");', "fe.invalid_value", 4);
  await expectError(
    head + 'c.addLifecycleRule({ id: "a", status: "Enabled" }); c.setLifecycle({});',
    "fe.already_set",
  );
});

Deno.test("scalar items take the value itself; undefined fields are left out", async () => {
  await expectError('const t = new fake.Tagged("t", { name: "t" });\nt.addLabel();', "fe.invalid_value");
  const result = await run(`
const t = new fake.Tagged("t", { name: "t", labels: ["a"] });
t.addLabel("b");
const c = new fake.Composite("c", { name: "c-1" });
c.setEncryption({ algorithm: "KMS", keyId: undefined });
`);
  expect(node(result.ir, "t").properties.Labels, ["a", "b"]);
  expect(node(result.ir, "c").properties.Encryption, { Algorithm: "KMS" });
});
