/** The Deno synth sandbox (06 § Sandbox, Deno): what a program can and cannot do, through the real flags. */
import { canonicalize } from "../src/jcs.ts";
import { REPO, synth } from "./host.ts";

const manifest = JSON.parse(
  Deno.readTextFileSync(`${REPO}/vendor/buldoz/docs/specs/m0/fake-registry/manifest.json`),
);

Deno.test("the sandbox denies network, processes, env, ffi, sys and files outside the program", async () => {
  const result = await synth(`${REPO}/tests/programs/sandbox/main.ts`, {
    hello: { stack: "demo", project: "shop", config: {} },
    registries: { fake: { root: manifest.root, path: `${REPO}/vendor/buldoz/docs/specs/m0/fake-registry` } },
  });
  if (result.error) throw new Error(`${result.error.code}: ${result.error.message}\n${result.stderr}`);
  const outputs = result.ir.outputs;
  const random = outputs.random;
  delete outputs.random;
  const expected = {
    net: "TypeError", // fetch rejects with a TypeError: "Requires net access"
    run: "NotCapable",
    env: "NotCapable",
    read_outside: "NotCapable",
    read_program: "allowed",
    write_program: "NotCapable",
    write_tmp: "allowed",
    ffi: "NotCapable",
    sys: "NotCapable",
    import_outside: "TypeError",
  };
  if (canonicalize(outputs) !== canonicalize(expected)) {
    throw new Error(`sandbox outcomes: ${JSON.stringify(outputs)}`);
  }
  // --seed=1: Math.random is the same on every run (B10)
  const again = await synth(`${REPO}/tests/programs/sandbox/main.ts`, {
    hello: { stack: "demo", project: "shop", config: {} },
    registries: { fake: { root: manifest.root, path: `${REPO}/vendor/buldoz/docs/specs/m0/fake-registry` } },
  });
  if (again.ir.outputs.random !== random) throw new Error("Math.random differs between runs");
});
