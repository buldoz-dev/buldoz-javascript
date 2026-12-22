/**
 * Provider functions in the program (20, FN5): `b.fn.*` and
 * `providers.<ns>.fn.*` build the IR call node; inspecting a result is a
 * lock-backed `fn:` lookup. In process (`testing.synth`), against the fake
 * bundle (`fake::concat`, `coalesce`, `echo`, `parse_port`, `split`) and the
 * engine's built-in bundle (vendored).
 */
import { synth } from "../src/testing.ts";
import type { Json } from "../src/state.ts";
import { BuldozError, RpcError } from "../src/errors.ts";
import { isFunctionRef, pinnedFunctions } from "../src/functions.ts";
import { REPO } from "./host.ts";

function assertEquals(actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}`);
  }
}

function assert(condition: boolean, message = "assertion failed"): void {
  if (!condition) throw new Error(message);
}

const FAKE = `${REPO}/vendor/buldoz/docs/specs/m0/fake-registry`;
const BUILTIN = `${REPO}/vendor/buldoz/builtin-registry`;
const CONFIG = { "fake:region": "eu-west-3", "fake:account": "000000000001" };

type Call = [string, Json[], Json];

async function run(
  source: string,
  calls: Call[] = [],
  files: Record<string, Uint8Array> = {},
): Promise<Json> {
  const root = await Deno.makeTempDir({ prefix: "bdz-fn-" });
  for (const [name, bytes] of Object.entries(files)) {
    if (name.includes("/")) {
      await Deno.mkdir(`${root}/${name.slice(0, name.lastIndexOf("/"))}`, { recursive: true });
    }
    await Deno.writeFile(`${root}/${name}`, bytes);
  }
  await Deno.writeTextFile(
    `${root}/main.ts`,
    `import * as b from "@buldoz-dev/buldoz";\nconst { fake } = b.providers;\n${source}`,
  );
  const entries = Object.fromEntries(calls.map(([ref, args, value], i) => [
    `sha256:${String(i).padStart(64, "0")}`,
    { kind: `fn:${ref}`, args: { args }, value, resolved_at: "2026-12-21T00:00:00Z" },
  ]));
  return await synth(`${root}/main.ts`, {
    config: CONFIG,
    registries: { fake: FAKE, buldoz: BUILTIN },
    lock: { entries },
  });
}

async function failure(
  source: string,
  calls: Call[] = [],
  files: Record<string, Uint8Array> = {},
): Promise<BuldozError | RpcError> {
  try {
    await run(source, calls, files);
  } catch (error) {
    if (error instanceof BuldozError || error instanceof RpcError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

function props(ir: Json, address: string): Json {
  return ir.resources.find((r: Json) => r.address === address).properties;
}

function withoutOrigin(node: Json): Json {
  const { origin: _origin, ...rest } = node;
  return rest;
}

Deno.test("a function ref is a key whose namespace is followed by `::`", () => {
  assert(isFunctionRef("fake::split") && isFunctionRef("buldoz::cidrsubnet@1"));
  assert(!isFunctionRef("fake:Tagged") && !isFunctionRef("aws:AWS::S3::Bucket"));
});

Deno.test("names pin to the only version, else the manifest's default; an ambiguous one is left out", () => {
  const index = {
    "b::a@1": "h",
    "b::c@1": "h",
    "b::c@2": "h",
    "b::d@1": "h",
    "b::d@2": "h",
    "b::parse_it": "h",
  };
  const pinned = pinnedFunctions(index, { defaults: { "b::c": "b::c@2" } });
  assertEquals([...pinned], [["a", "b::a@1"], ["c", "b::c@2"], ["parseIt", "b::parse_it"]]);
});

Deno.test("the namespace lists types only; its functions are the fn member", async () => {
  const ir = await run(`
    b.export("fns", Object.keys(fake.fn).sort().join(","));
    new fake.Tagged("t", { name: "t" });
  `);
  assertEquals(ir.outputs.fns, "coalesce,concat,echo,parsePort,split");
  const error = await failure(`fake.fn.splt(",", "a");`);
  assert(
    error.code === "fe.unknown_property" && error.message.includes("did you mean 'split'"),
    error.message,
  );
});

Deno.test("a call is a pinned node; the namespace goes into the IR's registries", async () => {
  const ir = await run(`
    const web = new fake.Tagged("web", { name: "web" });
    new fake.Named("n", { name: "n", target: b.fn.cidrsubnet("10.0.0.0/16", 8, 3) });
    new fake.Named("h", { name: "h", target: fake.fn.concat("-", "a", web.endpoint) });
  `);
  const target = props(ir, "n").Target;
  assertEquals(withoutOrigin(target), { $t: "fn", fn: "buldoz::cidrsubnet@1", args: ["10.0.0.0/16", 8, 3] });
  assert(target.origin.file.startsWith("main.ts") && target.origin.line === 5, JSON.stringify(target.origin));
  assertEquals(props(ir, "h").Target.args, ["-", "a", { $t: "ref", address: "web", path: ["Endpoint"] }]);
  assertEquals(Object.keys(ir.registries).sort(), ["buldoz", "fake"]);
});

for (
  const [call, message] of [
    [`b.fn.cidrsubnet("10.0.0.0/16", 8)`, "takes 3 arguments, 2 given"],
    [`b.fn.cidrsubnet("10.0.0.0/16", 8, 3, 4)`, "takes 3 arguments, 4 given"],
    [`fake.fn.concat()`, "takes at least 1 argument, 0 given"],
  ]
) {
  Deno.test(`${call}: fe.invalid_value at the call`, async () => {
    const error = await failure(`${call};\nnew fake.Tagged("t", { name: "t" });`);
    assert(error.code === "fe.invalid_value" && error.message.includes(message), error.message);
    assert(
      error instanceof BuldozError && error.origin?.line === 3,
      JSON.stringify((error as BuldozError).origin),
    );
  });
}

for (
  const arg of [`b.secretRef("ssm:/x")`, `["a", b.secret("s3cret")]`, `b.secret("x").apply((s) => s + "!")`]
) {
  Deno.test(`a sensitive argument (${arg}) is fe.sensitive_function_arg`, async () => {
    const error = await failure(`b.fn.jsonencode(${arg});`);
    assert(
      error.code === "fe.sensitive_function_arg" && error.message.includes("'v' is sensitive"),
      error.message,
    );
  });
}

// ---------------------------------------------------------------------------- templatefile (FN6)

const utf8 = (text: string) => new TextEncoder().encode(text);

Deno.test("b.fn.templatefile reads the file and calls over its text", async () => {
  const text = "\ufeffport=${port}\r\n%{ for n in names ~}\n${n} \u00e9\n%{ endfor ~}\n";
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(text.slice(1))]);
  const ir = await run(
    `
    const web = new fake.Tagged("web", { name: "web" });
    new fake.Named("a", { name: "a", target: b.fn.templatefile("templates/web.tftpl", { port: 80, names: ["x"] }) });
    new fake.Named("u", {
      name: "u",
      target: b.fn.templatefile(new URL("./templates/web.tftpl", import.meta.url), { port: web.endpoint, names: [] }),
    });
  `,
    [],
    { "templates/web.tftpl": bytes },
  );
  const a = props(ir, "a").Target;
  assertEquals(withoutOrigin(a), {
    $t: "fn",
    fn: "buldoz::templatefile@1",
    args: [text, { port: 80, names: ["x"] }],
  });
  assert(a.origin.file.startsWith("main.ts") && a.origin.line === 5, JSON.stringify(a.origin));
  assertEquals(props(ir, "u").Target.args, [text, {
    port: { $t: "ref", address: "web", path: ["Endpoint"] },
    names: [],
  }]);
  assert(!JSON.stringify(ir).includes("tftpl"), "a path reached the IR");
});

for (
  const [call, message] of [
    [`b.fn.templatefile("missing.tftpl")`, "cannot read 'missing.tftpl'"],
    [`b.fn.templatefile(".")`, "cannot read '.'"],
    [`b.fn.templatefile("latin1.tftpl")`, "'latin1.tftpl' is not UTF-8"],
    [`b.fn.templatefile("ok.tftpl", ["a"] as never)`, "vars must be an object"],
    [`b.fn.templatefile(new fake.Tagged("w", { name: "w" }).endpoint as never)`, "known at synth"],
  ]
) {
  Deno.test(`${call}: fe.invalid_value at the call`, async () => {
    const error = await failure(`${call};\nnew fake.Tagged("t", { name: "t" });`, [], {
      "latin1.tftpl": new Uint8Array([0xe9, 0x74, 0xe9]),
      "ok.tftpl": utf8("ok"),
    });
    assert(error.code === "fe.invalid_value" && error.message.includes(message), error.message);
    assert(
      error instanceof BuldozError && error.origin?.line === 3,
      JSON.stringify((error as BuldozError).origin),
    );
  });
}

Deno.test("b.fn.templatefile refuses a sensitive variable", async () => {
  const error = await failure(`b.fn.templatefile("t.tftpl", { pw: b.secretRef("ssm:/x") });`, [], {
    "t.tftpl": utf8("${pw}"),
  });
  assert(
    error.code === "fe.sensitive_function_arg" && error.message.includes("'vars' is sensitive"),
    error.message,
  );
});

Deno.test("inspecting a result is a locked fn: lookup, once per call", async () => {
  const ir = await run(
    `
    for (const part of fake.fn.split(",", "a,b")) new fake.Tagged(\`item-\${part}\`, { name: \`item-\${part}\` });
    const host = b.fn.cidrhost("10.0.0.0/24", 5);
    b.export("len", host.length);
    b.export("first", host[0]);
    b.export("port", Number(fake.fn.parsePort("80")) + 1);
    b.export("parts", [...fake.fn.split(",", "a,b")].length);
    new fake.Named("lazy", { name: "lazy", target: b.fn.cidrhost("10.0.0.0/24", 6) });
  `,
    [
      ["fake::split", [",", "a,b"], ["a", "b"]],
      ["buldoz::cidrhost@1", ["10.0.0.0/24", 5], "10.0.0.5"],
      ["fake::parse_port", ["80"], 80],
      ["buldoz::cidrhost@1", ["10.0.0.0/24", 6], "10.0.0.6"],
    ],
  );
  assertEquals(ir.resources.map((r: Json) => r.address).sort(), ["item-a", "item-b", "lazy"]);
  assertEquals(ir.outputs.len, 8);
  assertEquals(ir.outputs.first, "1");
  assertEquals(ir.outputs.port, 81);
  assertEquals(ir.outputs.parts, 2);
});

Deno.test("a nested call is inspected with its arguments", async () => {
  const ir = await run(`b.export("n", b.fn.base64encode(b.fn.jsonencode({ a: 1 })).length);`, [
    ["buldoz::jsonencode@1", [{ a: 1 }], '{"a":1}'],
    ["buldoz::base64encode@1", ['{"a":1}'], "eyJhIjoxfQ=="],
  ]);
  assertEquals(ir.outputs.n, 12);
});

Deno.test("a result not in the lock is LockMiss", async () => {
  const error = await failure(`b.export("n", [...fake.fn.split(",", "a,b")].length);`);
  assert(error.code === "LockMiss" && error.message.includes("fn:fake::split"), error.message);
});

Deno.test("inspecting a call over an unknown is fe.unknown_at_synth", async () => {
  const error = await failure(`
    const web = new fake.Tagged("web", { name: "web" });
    b.export("n", fake.fn.split(",", web.endpoint).length);
  `);
  assert(error.code === "fe.unknown_at_synth" && error.message.includes("argument 2"), error.message);
});

Deno.test("apply over a result runs for real when its arguments are known", async () => {
  const ir = await run(
    `
    const host = b.fn.cidrhost("10.0.0.0/24", 5);
    new fake.Tagged("t", { name: host.apply((h: string) => "host-" + h.split(".")[3]) });
  `,
    [["buldoz::cidrhost@1", ["10.0.0.0/24", 5], "10.0.0.5"]],
  );
  assertEquals(props(ir, "t").Name, "host-5");
});
