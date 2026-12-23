/**
 * The engine's language-neutral front-end cases (12 § A8, 07 § B′), run
 * against this front-end: `vendor/buldoz/conformance/fixtures/frontend-cases`
 * (copied from buldoz, vendor/SOURCES.json) describes each scenario and its
 * expected IR or error code; `conformance/<case>/main.ts` is the TypeScript
 * program for it. Each runs in the Deno synth sandbox (tests/host.ts).
 *
 * A case without a program fails unless it is listed in `SKIPS` with the reason.
 */
import { canonicalize } from "../src/jcs.ts";
import { type Json, REPO, synth } from "./host.ts";

const CASES_DIR = `${REPO}/vendor/buldoz/conformance/fixtures/frontend-cases`;
const PROGRAMS = `${REPO}/conformance`;
// a case's `registries` (12 § A8): the fake bundle, the engine's built-in one (`buldoz`, 20), and `cmd`, the
// bundle of the provider SDK's `buldoz:command` built-in (engine spec 19 § bdz.Command)
const BUNDLES: Record<string, string> = {
  fake: `${REPO}/vendor/buldoz/docs/specs/m0/fake-registry`,
  buldoz: `${REPO}/vendor/buldoz/builtin-registry`,
  cmd: `${CASES_DIR}/_registries/cmd`,
};
// what hello says of a case's registry besides its root and path (the engine's HELLO_MARKS, 06 § Methods, 19)
const HELLO_MARKS: Record<string, Json> = { cmd: { project: true, builtin: "command", code: [] } };
const CASES = [...Deno.readDirSync(CASES_DIR)]
  .filter((e) => e.isDirectory && exists(`${CASES_DIR}/${e.name}/case.json`))
  .map((e) => e.name)
  .sort();

/** case -> why this front-end does not run it. */
export const SKIPS: Record<string, string> = {
  "err-unknown-bool":
    "JavaScript cannot intercept truthiness: an Output is an object, always truthy (use cel())",
  "err-unknown-eq": "JavaScript cannot intercept `==`/`===` between an object and a string (use cel())",
};

function exists(path: string): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}

function load(path: string): Json {
  return JSON.parse(Deno.readTextFileSync(path));
}

/** A function call's `origin` (its call site, 20) is language-specific like a node's; a `lit` is data. */
function stripCallOrigins(value: Json): Json {
  if (Array.isArray(value)) return value.map(stripCallOrigins);
  if (value === null || typeof value !== "object" || value.$t === "lit") return value;
  const out: Json = {};
  for (const [k, v] of Object.entries(value)) {
    if (!(k === "origin" && value.$t === "fn")) out[k] = stripCallOrigins(v);
  }
  return out;
}

function semantic(ir: Json): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(ir)) if (k !== "program" && k !== "diagnostics") out[k] = v;
  out.resources = (ir.resources ?? []).map((node: Json) => {
    const { origin: _origin, ...rest } = node;
    return rest;
  });
  return stripCallOrigins(out);
}

function fail(message: string): never {
  throw new Error(message);
}

function assertSameIR(actual: Json, expected: Json): void {
  if (canonicalize(actual) === canonicalize(expected)) return;
  const pretty = (v: Json) => JSON.stringify(JSON.parse(canonicalize(v)), null, 1).split("\n");
  const [a, e] = [pretty(actual), pretty(expected)];
  const diff: string[] = [];
  for (let i = 0; i < Math.max(a.length, e.length) && diff.length < 40; i++) {
    if (a[i] !== e[i]) diff.push(`  line ${i + 1}: got ${a[i] ?? "<end>"} | want ${e[i] ?? "<end>"}`);
  }
  fail(`IR differs from the expected one:\n${diff.join("\n")}\n--- got:\n${JSON.stringify(actual, null, 2)}`);
}

function registries(kase: Json): Record<string, { root: string; path: string }> {
  return Object.fromEntries(
    (kase.registries ?? ["fake"]).map((ns: string) => [
      ns,
      { root: load(`${BUNDLES[ns]}/manifest.json`).root, path: BUNDLES[ns], ...HELLO_MARKS[ns] },
    ]),
  );
}

Deno.test("every case has a program or a skip", () => {
  const missing = CASES.filter((c) => !(c in SKIPS) && !exists(`${PROGRAMS}/${c}/main.ts`));
  if (missing.length) fail(`cases without a program: ${missing.join(", ")}`);
  const stale = Object.keys(SKIPS).filter((s) => !CASES.includes(s) || exists(`${PROGRAMS}/${s}/main.ts`));
  if (stale.length) fail(`stale skips: ${stale.join(", ")}`);
  const extra = [...Deno.readDirSync(PROGRAMS)].filter((e) => e.isDirectory && !CASES.includes(e.name));
  if (extra.length) fail(`programs without a case: ${extra.map((e) => e.name).join(", ")}`);
});

for (const name of CASES) {
  Deno.test({
    name: `case ${name}`,
    ignore: name in SKIPS,
    fn: async () => {
      const dir = `${CASES_DIR}/${name}`;
      const kase = load(`${dir}/case.json`);
      const input = {
        hello: kase.hello,
        mode: kase.mode,
        registries: registries(kase),
        lock: kase.lock ? load(`${dir}/${kase.lock}`) : undefined,
        answers: kase.answers ?? {},
      };
      const expect = kase.expect;
      const runs: string[] = [];
      for (let i = 0; i < (kase.repeat ?? 1); i++) {
        const result = await synth(`${PROGRAMS}/${name}/main.ts`, input);
        if (result.error) {
          if (!expect.error) {
            fail(`expected an IR, got ${result.error.code}: ${result.error.message}\n${result.stderr}`);
          }
          if (result.error.code !== expect.error.code) {
            fail(
              `expected ${expect.error.code}, got ${result.error.code}: ${result.error.message}\n${result.stderr}`,
            );
          }
          if (expect.error.origin === "entry" && result.error.origin?.file !== "main.ts") {
            fail(
              `error origin ${
                JSON.stringify(result.error.origin)
              }, expected main.ts: ${result.error.message}`,
            );
          }
          return;
        }
        if (!expect.ir) fail(`expected ${expect.error.code}, got an IR`);
        assertSameIR(semantic(result.ir), load(`${dir}/${expect.ir}`));
        runs.push(canonicalize(result.ir));
      }
      if (new Set(runs).size !== 1) fail("repeated runs gave different IRs (SY-01)");
    },
  });
}
