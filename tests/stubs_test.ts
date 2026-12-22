/**
 * Generated `.d.ts` stubs (12 § C2, F2): `vendor/buldoz/stubs/fake.d.ts` is
 * the engine's rendering of the fake bundle (`bdz sdk stubs`, golden in
 * buldoz-dev/buldoz), `buldoz.d.ts` that of its built-in functions bundle
 * (20). Loaded through `compilerOptions.types`, they augment this package's
 * `ProviderRegistry` and `BuiltinFunctions`, so `deno check` types
 * `b.providers.fake` (with its `fn` member) and `b.fn` fully: these tests
 * type-check a program that uses the typed surface, and watch ones that
 * misuse it fail.
 */
import { REPO } from "./host.ts";

const STUBS = [`${REPO}/vendor/buldoz/stubs/fake.d.ts`, `${REPO}/vendor/buldoz/stubs/buldoz.d.ts`];

const GOOD = `
import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;
const dlq = new fake.Tagged("orders-dlq", { name: "x-dlq", size: 5, mode: "fast" });
const orders = new fake.Composite("orders", { name: "orders" }, { protect: true });
orders.setEncryption({ algorithm: "KMS" });
const rule = orders.addLifecycleRule({ id: "logs", status: "Enabled", expirationInDays: 30 });
new fake.Named("policy", {
  name: "p",
  policy: { Statement: [{ Resource: dlq.arn }] },
  target: b.interpolate\`https://\${orders.arn}/hook\`,
});
new fake.Member("m", { groupId: "g", memberName: "n" });
const sized: b.Output<number> = dlq.size;
b.export("rule_id", rule.id);
b.export("size", sized);
const port: b.Output<number> = fake.fn.parsePort("80");
const joined: b.Output<string> = fake.fn.concat("-", "a", dlq.arn, "c");
const subnet: b.Output<string> = b.fn.cidrsubnet("10.0.0.0/16", 8, port);
const page: b.Output<string> = b.fn.templatefile("web.tftpl", { port, arn: dlq.arn });
const relative: b.Output<string> = b.fn.templatefile(new URL("./web.tftpl", import.meta.url));
b.export("page", page);
b.export("relative", relative);
b.export("joined", joined);
b.export("subnet", subnet);
`;

// 20: a function's parameter types come from its entry
const WRONG_FN_ARG = `
import * as b from "@buldoz-dev/buldoz";

b.export("x", b.providers.fake.fn.split(",", 3));
`;

const WRONG_BUILTIN_ARG = `
import * as b from "@buldoz-dev/buldoz";

b.export("x", b.fn.cidrsubnet("10.0.0.0/16", "8", 3));
`;

// 20 § templatefile@1: the path is known at synth, not an Output (the file is read then)
const TEMPLATE_PATH_OUTPUT = `
import * as b from "@buldoz-dev/buldoz";

b.export("x", b.fn.templatefile(b.providers.fake.fn.echo("web.tftpl"), {}));
`;

// fake:Member requires args (groupId, memberName): the constructor's args parameter is required
const MISSING_ARGS = `
import * as b from "@buldoz-dev/buldoz";

new b.providers.fake.Member("m");
b.export("x", "y");
`;

async function check(code: string): Promise<{ ok: boolean; stderr: string }> {
  const dir = await Deno.makeTempDir({ prefix: "bdz-stubs-" });
  await Deno.writeTextFile(
    `${dir}/deno.json`,
    JSON.stringify({
      imports: { "@buldoz-dev/buldoz": `${REPO}/src/mod.ts` },
      compilerOptions: { types: STUBS },
    }),
  );
  await Deno.writeTextFile(`${dir}/main.ts`, code);
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["check", "--quiet", "main.ts"],
    cwd: dir,
    stdout: "null",
    stderr: "piped",
  }).output();
  return { ok: out.success, stderr: new TextDecoder().decode(out.stderr) };
}

Deno.test("a typed program checks against the vendored stub", async () => {
  const result = await check(GOOD);
  if (!result.ok) throw new Error(`deno check failed:\n${result.stderr}`);
});

Deno.test("the stub catches a missing required args object", async () => {
  const result = await check(MISSING_ARGS);
  if (result.ok) throw new Error("deno check passed; the stub should require fake.Member's args");
  if (!result.stderr.includes("MemberArgs")) {
    throw new Error(`expected a MemberArgs error, got:\n${result.stderr}`);
  }
});

for (
  const [what, code] of [["provider", WRONG_FN_ARG], ["built-in", WRONG_BUILTIN_ARG], [
    "templatefile",
    TEMPLATE_PATH_OUTPUT,
  ]]
) {
  Deno.test(`the stub types a ${what} function's parameters`, async () => {
    const result = await check(code);
    if (result.ok) throw new Error(`deno check passed; the stub should refuse a number/string mix-up`);
    if (!result.stderr.includes("not assignable to parameter")) {
      throw new Error(`expected a parameter type error, got:\n${result.stderr}`);
    }
  });
}
