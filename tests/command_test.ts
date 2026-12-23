/**
 * `Command` (`@buldoz-dev/buldoz/command`, engine spec 19 § bdz.Command, PP5-2) beyond the shared front-end
 * cases `command-*`: the refusals (functions, empty argv, missing create, provider choice) and the lifecycle
 * merges, in process (`testing.synth`) against the vendored `buldoz:command` bundle (`_registries/cmd`).
 */
import { synth } from "../src/testing.ts";
import type { Json } from "../src/state.ts";
import { BuldozError } from "../src/errors.ts";
import { REPO } from "./host.ts";

function assertEquals(actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}`);
  }
}

function assert(condition: boolean, message = "assertion failed"): void {
  if (!condition) throw new Error(message);
}

const CMD = `${REPO}/vendor/buldoz/conformance/fixtures/frontend-cases/_registries/cmd`;
const FAKE = `${REPO}/vendor/buldoz/docs/specs/m0/fake-registry`;
const ALL = ["create", "delete", "dir", "environment", "interpreter", "update"].map((n) => [n]);

async function run(source: string, builtins: Record<string, string> = { cmd: "command" }): Promise<Json> {
  const root = await Deno.makeTempDir({ prefix: "bdz-command-" });
  await Deno.writeTextFile(
    `${root}/main.ts`,
    `import * as b from "@buldoz-dev/buldoz";\nimport { Command } from "@buldoz-dev/buldoz/command";\n${source}`,
  );
  const registries: Record<string, string> = { fake: FAKE };
  for (const ns of Object.keys(builtins)) registries[ns] = CMD;
  return await synth(`${root}/main.ts`, {
    config: { "fake:region": "eu-west-3", "fake:account": "000000000001" },
    registries,
    builtins,
  });
}

async function failure(source: string, code: string, contains: string, builtins?: Record<string, string>) {
  try {
    await run(source, builtins);
  } catch (error) {
    if (!(error instanceof BuldozError)) throw error;
    assertEquals(error.code, code);
    assert(error.message.includes(contains), `'${error.message}' misses '${contains}'`);
    assert(error.origin?.file.startsWith("main.ts") === true, `origin ${JSON.stringify(error.origin)}`);
    return;
  }
  throw new Error(`expected ${code}`);
}

Deno.test("Command: a TypeScript function is refused (no callables, 19 PP5-2)", async () => {
  await failure(
    'new Command("c", { create: () => "x" });',
    "fe.invalid_value",
    "a TypeScript function cannot be a command",
  );
  await failure(
    'new Command("c", { create: "true", delete: async function cleanup() {} });',
    "fe.invalid_value",
    "Command delete: a TypeScript function",
  );
});

Deno.test("Command: argv, {call}, and the refused shapes", async () => {
  const ir = await run('new Command("c", { create: { call: "ops.seed:seed" }, update: ["echo", 1.5] });');
  assertEquals(ir.resources[0].properties, { create: { call: "ops.seed:seed" }, update: ["echo", 1.5] });
  assert(!("lifecycle" in ir.resources[0]), "an update command: no replace_on_paths, no lifecycle");
  await failure('new Command("c", { create: [] });', "fe.invalid_value", "an empty argv");
  await failure('new Command("c", { create: ["a", true] });', "fe.invalid_value", "not boolean");
  await failure(
    'new Command("c", { create: { run: "x" } });',
    "fe.invalid_value",
    '{call: "module:function"}',
  );
  await failure('new Command("c", { create: 3 });', "fe.invalid_value", "not number");
  await failure('new Command("c", {} as any);', "fe.missing_required", "create is required");
  await failure('new Command("c", { create: "x", triggers: "v1" as any });', "fe.invalid_value", "triggers");
});

Deno.test("Command: lifecycle merges with the options", async () => {
  const ir = await run(`
    new Command("c", { create: "x", triggers: ["t1"] }, {
      replaceOnChanges: ["secretOutputs", "create"],
      replacementTrigger: "r0",
      ignoreChanges: ["dir"],
      additionalSecretOutputs: ["stderr", "stdout", "stdout"],
      protect: true,
    });
  `);
  const node = ir.resources[0];
  assertEquals(node.lifecycle.replace_on, ["r0", "t1"]);
  assertEquals(node.lifecycle.replace_on_paths, [...ALL.slice(0, 5), ["secret_outputs"], ALL[5]]);
  assertEquals(node.lifecycle.ignore_changes, [["dir"], ["secret_outputs"]]);
  assertEquals(node.lifecycle.protect, true);
  assertEquals(node.properties.secret_outputs, ["stderr", "stdout"]);
  assertEquals(node.sensitive_paths, [["stderr"], ["stdout"]]);
});

Deno.test("Command: the provider — the only builtin namespace, opts.provider, none, several", async () => {
  await failure(
    'new Command("c", { create: "x" });',
    "fe.no_provider",
    '[providers] cmd = { project = "buldoz:command" }',
    {},
  );
  const two = { cmd: "command", ops: "command" };
  await failure('new Command("c", { create: "x" });', "fe.ambiguous_provider", "cmd, ops", two);
  const ir = await run(
    'new Command("c", { create: "x" }, { provider: new b.providers.cmd.Provider("main") });',
    two,
  );
  assertEquals([ir.resources[0].backend, ir.backends["cmd.main"]], ["cmd.main", { kind: "cmd", config: {} }]);
  await failure(
    'new Command("c", { create: "x" }, { provider: new b.providers.fake.Provider("p", { region: "r" }) });',
    "fe.wrong_provider",
    "provider fake.p is not a buldoz:command provider (cmd)",
  );
});

Deno.test("Command: stdout/stderr are not referencable; other attributes are; the raw class stays", async () => {
  await failure(
    'const c = new Command("c", { create: "x" }); b.export("e", c.stderr);',
    "fe.not_referencable",
    "cmd:Command.stderr is recorded, not referencable",
  );
  const ir = await run(`
    const c = new Command("c", { create: "x" });
    new b.providers.cmd.Command("raw", { create: ["echo", c.id] });
  `);
  const raw = ir.resources.find((r: Json) => r.address === "raw");
  assertEquals(raw.properties.create, ["echo", { $t: "ref", address: "c", path: ["id"] }]);
  assert(!("lifecycle" in raw), "the registry class adds no lifecycle");
});
