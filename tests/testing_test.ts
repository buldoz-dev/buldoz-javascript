/**
 * In-process `testing.synth` (12 § B10, § C4): the mirror of buldoz-python's
 * `buldoz.testing.synth`, no engine and no sandbox — programs run in this
 * test process, answered from fixtures.
 */
import { synth } from "../src/testing.ts";
import type { Json } from "../src/state.ts";
import { BuldozError, RpcError } from "../src/errors.ts";
import { REPO } from "./host.ts";

function assertEquals(actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}`);
  }
}

function assert(condition: boolean, message = "assertion failed"): void {
  if (!condition) throw new Error(message);
}

/** The RpcError a promise rejects with (fails when it resolves). */
async function rejection(run: () => Promise<unknown>, contains: string): Promise<RpcError> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    assert(error.message.includes(contains), `'${error.message}' misses '${contains}'`);
    return error;
  }
  throw new Error("expected a rejection");
}

const BUNDLE = `${REPO}/vendor/buldoz/docs/specs/m0/fake-registry`;
const CONFIG = { "fake:region": "eu-west-3", "fake:account": "000000000001" };

async function program(files: Record<string, string>): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "bdz-testing-" });
  for (const [name, text] of Object.entries(files)) {
    await Deno.mkdir(`${root}/${name}`.slice(0, `${root}/${name}`.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(`${root}/${name}`, text);
  }
  return `${root}/main.ts`;
}

Deno.test("known values drive apply; autonames stay unresolved", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      const { fake } = b.providers;
      const src = new fake.Tagged("src");
      new fake.Tagged("dst", { name: src.id.apply((i: string) => i.replace("tg", "copy")) });
    `,
  });
  const ir = await synth(entry, {
    config: CONFIG,
    registries: { fake: BUNDLE },
    known: { "src#Id": "tg-1" },
  });
  const names = Object.fromEntries(ir.resources.map((r: Json) => [r.address, r.properties.Name]));
  assertEquals(names.dst, "copy-1");
  assertEquals(names.src.$t, "autoname");
  assertEquals(ir.known_reads[0].address, "src");
});

Deno.test("apply traces when nothing is known", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      const { fake } = b.providers;
      const src = new fake.Tagged("src", { name: "s" });
      new fake.Tagged("dst", { name: src.id.apply((i: string) => "copy-" + i) });
    `,
  });
  const ir = await synth(entry, { config: CONFIG, registries: { fake: BUNDLE } });
  const dst = ir.resources.find((r: Json) => r.address === "dst");
  assertEquals(dst.properties.Name, {
    $t: "interp",
    parts: ["copy-", { $t: "ref", address: "src", path: ["Id"] }],
  });
});

Deno.test("stack values come from the stacks option", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      const { fake } = b.providers;
      const net = new b.StackReference("net");
      new fake.Tagged("app", { name: net.getOutput("prefix").apply((p: string) => p + "-app") });
    `,
  });
  const ir = await synth(entry, {
    config: CONFIG,
    registries: { fake: BUNDLE },
    stacks: { net: { exports: { prefix: "eu" } } },
  });
  assertEquals(ir.resources[0].properties.Name, "eu-app");
  assertEquals(ir.stack_reads[0].stack, "net");
  assertEquals(ir.stack_reads[0].export, "prefix");
});

Deno.test("answers take the engine's language-neutral lists", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      const { fake } = b.providers;
      const src = new fake.Tagged("src");
      new fake.Tagged("dst", { name: src.id.apply((i: string) => "x-" + i) });
    `,
  });
  const ir = await synth(entry, {
    config: CONFIG,
    registries: { fake: BUNDLE },
    answers: { known: [{ params: { address: "src", path: ["Id"] }, result: { value: "id-9" } }] },
  });
  const dst = ir.resources.find((r: Json) => r.address === "dst");
  assertEquals(dst.properties.Name, "x-id-9");
});

Deno.test("lookups and data sources answer from the lock only", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      import { officeCidrs } from "./net.ts";
      const { fake } = b.providers;
      new fake.Provider("main", { region: "eu-west-3", account: "1" });
      const cidrs = officeCidrs({ site: "paris" });
      new fake.Tagged("sg", { name: "sg", labels: cidrs });
    `,
    "net.ts": `
      import * as b from "@buldoz-dev/buldoz";
      export const officeCidrs = b.dataSource("officeCidrs", ({ site }: { site: string }) => [site]);
    `,
  });
  const lock = {
    entries: {
      "sha256:feed": {
        kind: "data:net:officeCidrs",
        args: { site: "paris" },
        value: ["198.51.100.0/24"],
      },
    },
  };
  const ir = await synth(entry, { config: CONFIG, registries: { fake: BUNDLE }, lock });
  assertEquals(ir.resources[0].properties.Labels, ["198.51.100.0/24"]);

  const miss = await rejection(
    () => synth(entry, { config: CONFIG, registries: { fake: BUNDLE } }),
    "is not in the lock file",
  );
  assertEquals(miss.code, "LockMiss");
});

Deno.test("a program that declares nothing is NoEmit", async () => {
  const entry = await program({ "main.ts": `export const nothing = 1;\n` });
  const error = await rejection(() => synth(entry), "declared nothing");
  assertEquals(error.code, "NoEmit");
});

Deno.test("the entry's declarations run again on a second call", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      const { fake } = b.providers;
      new fake.Tagged("one", { name: "a" });
    `,
  });
  const first = await synth(entry, { config: CONFIG, registries: { fake: BUNDLE } });
  const again = await synth(entry, { config: CONFIG, registries: { fake: BUNDLE } });
  assertEquals(again.resources, first.resources);
  assert(first.resources.length === 1);
});

Deno.test("components: a key, depends on a component, providerFor (12 § B5)", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      const { fake } = b.providers;
      class Net extends b.ComponentResource {
        inner: b.ComponentResource;
        constructor(name: string, opts: b.ResourceOptions = {}) {
          super("acme:index:Net", name, {}, opts);
          new fake.Tagged("a", { name: name + (opts.key ?? "") }, { parent: this });
          this.inner = new b.ComponentResource("acme:index:Inner", "in", {}, { parent: this });
        }
      }
      const second = new fake.Provider("second", { region: "us-east-1", account: "000000000002" });
      const eu = new Net("net", { key: "eu", providers: [second] });
      new fake.Tagged("app", { name: "app" }, { dependsOn: eu, provider: eu.inner.providerFor("fake") });
      new fake.Tagged("c", { name: "c" }, { parent: eu.inner });
      new fake.Tagged("d", { name: "d" }, { provider: b.defaultProvider("fake") });
    `,
  });
  const ir = await synth(entry, { config: CONFIG, registries: { fake: BUNDLE } });
  const nodes = Object.fromEntries(ir.resources.map((r: Json) => [r.address, r]));
  assertEquals(Object.keys(nodes).sort(), ["app", "d", "net:eu/a", "net:eu/in/c"]);
  assertEquals(nodes.app.lifecycle, { depends_on: ["net:eu/a", "net:eu/in/c"] });
  assertEquals([nodes.app.backend, nodes.d.backend], ["fake.second", "fake.default"]);
});

Deno.test("a component the resource is declared in cannot be in its dependsOn", async () => {
  const entry = await program({
    "main.ts": `
      import * as b from "@buldoz-dev/buldoz";
      const { fake } = b.providers;
      const x = new b.ComponentResource("acme:index:X", "x");
      const y = new b.ComponentResource("acme:index:Y", "y", {}, { parent: x, dependsOn: [x] });
    `,
  });
  try {
    await synth(entry, { config: CONFIG, registries: { fake: BUNDLE } });
  } catch (error) {
    if (!(error instanceof BuldozError)) throw error;
    assert(error.message.includes("contains it"), error.message);
    assertEquals(error.code, "fe.invalid_option");
    return;
  }
  throw new Error("expected fe.invalid_option");
});
