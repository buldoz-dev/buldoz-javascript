# Buldoz for JavaScript and TypeScript

The TypeScript/JavaScript front-end for [Buldoz](https://buldoz.dev), a fast infrastructure-as-code engine:
write programs in TypeScript or JavaScript, Buldoz plans and applies them.

Work in progress. Package: [`@buldoz-dev/buldoz`](https://jsr.io/@buldoz-dev/buldoz) on JSR
(`deno add jsr:@buldoz-dev/buldoz`). Synth runs on Deno, sandboxed.

See [buldoz-dev/buldoz](https://github.com/buldoz-dev/buldoz) for the engine and specs (the front-end contract
is `docs/specs/m0/12-frontend.md`), and
[buldoz-dev/buldoz-python](https://github.com/buldoz-dev/buldoz-python) for the Python front-end.

## A program

```ts
import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers; // one namespace per registry of the project: b.providers.aws.s3.Bucket, …

const stage = new b.Config().require("stage");
const dlq = new fake.Tagged("orders-dlq", { name: `${stage}-orders-dlq` });
const orders = new fake.Tagged("orders", { name: `${stage}-orders`, tags: { team: "core" } }, {
  protect: stage === "prod",
});
new fake.Named("orders-policy", {
  name: `${stage}-orders-policy`,
  policy: { Statement: [{ Effect: "Allow", Resource: dlq.arn }] },
  target: b.interpolate`https://${orders.endpoint}/hook`,
});
b.export("orders_arn", orders.arn);
```

`buldoz.toml`: `[project] runtime = "deno"`, `entry = "main.ts"`; the program's `deno.json` maps
`@buldoz-dev/buldoz` (and `@buldoz-dev/buldoz/synth`) to this package.

- Resource classes are built at runtime from the registry bundles the engine passes to synth (no generated
  classes): `new ns.Type(name, args, opts)`; CloudFormation-style types are `ns.<service>.Type`
  (`aws.s3.Bucket`, `aws.lambda.Function`). Properties are camelCase (the registry's names, as Pulumi's
  TypeScript SDKs spell them); registry names are accepted too.
- Compound settings (12 § A9): nested arguments, or the generated methods `setX(fields)` (once per object
  property: `bucket.setEncryption({ algorithm: "KMS" })`) and `addX(item)` (any number, in call order:
  `bucket.addLifecycleRule({ id: "logs", status: "Enabled" })`), folded into the resource's one IR node. They
  return a handle: an `Output` on the parent's property (`rule.id`), not a resource (no address).
- Options as in Pulumi (`protect`, `dependsOn`, `ignoreChanges`, `provider`, `parent`, `aliases`, `import`, …)
  plus Buldoz's `key` (address `name:key`) and `sinks`.
- Attributes are `Output`s: template literals and `+` carry them as tokens (turned into `interp` in the IR),
  `interpolate`/`concat` build the `interp` directly, `.apply()` runs on values known at plan and is traced
  otherwise, `cel()` is a lazy expression. JavaScript cannot intercept truthiness or `==`: test an `Output`
  with `cel()` or `.apply()`.
- `b.export(name, value)` declares an export (`exportValue` is the same function); module-level `export`s are
  not read. `b.group(name, opts?, fn)` is the anonymous component; `b.lookup(kind, args)` is a lock-backed
  lookup; `Config`, `StackReference`, `ComponentResource`, `secret`, `secretRef`, `nonsensitive` as in Pulumi.
- Components: the `key` option gives a component the segment `name:key`, as a resource's; a component in
  `dependsOn` stands for every resource under it (nested and later ones included); `component.providerFor(ns)`
  is the provider its children get, `b.defaultProvider(ns)` the one a top-level resource gets (12 § B5).

## Data sources

A user data source runs in the engine's worker — outside the synth sandbox, network allowed, resolve-phase
credentials — and its JSON result is pinned in `buldoz.lock` like a lookup (engine spec
`06 § User data sources`). Declare it as a top-level named export of a module of the project (not the entry),
the name repeated so the engine can check the declaration statically:

```ts
// net.ts
import * as b from "@buldoz-dev/buldoz";

export const officeCidrs = b.dataSource("officeCidrs", async ({ site }: { site: string }) => {
  const response = await fetch(`https://ipam.internal/sites/${site}`); // runs in the worker, not in synth
  return (await response.json()).cidrs;
});
```

```ts
// main.ts
import { officeCidrs } from "./net.ts";
new fake.Tagged("sg", { name: "office", labels: officeCidrs({ site: "paris" }) });
```

## Functions

Provider functions (engine spec 20) are `providers.<ns>.fn.<camelName>(…)` (`fake.fn.parsePort("80")`), the
engine's built-ins `b.fn.<camelName>(…)` (`b.fn.cidrsubnet("10.0.0.0/16", 8, 3)`, `b.fn.jsonencode(v)`). A
call is lazy: an `Output` the engine computes at plan, over values known only then too. Inspecting a result at
synth — `Number()`, iteration, `.length`, indexing — needs every argument to be a literal, and pins the value
in `buldoz.lock` (a `fn:` entry; `--locked` fails on a missing one). A sensitive argument is refused
(`fe.sensitive_function_arg`), as is a wrong number of arguments (`fe.invalid_value`).

`b.fn.templatefile(path, vars)` renders a Terraform `.tftpl` file (full template syntax, engine spec 20 §
templatefile@1): the file is read at synth — a relative path from the program root, or a `URL`
(`new URL("./web.tftpl", import.meta.url)`) — and only its text reaches the IR. A file that cannot be read as
UTF-8 is `fe.invalid_value`.

## Project providers

A project provider is a provider written in the project's own code (engine spec `19-project-providers.md`):
real create/read/update/delete, planned, journaled and recovered by the engine like any provider, its code
pinned by a fingerprint in `buldoz.lock`. Under Deno, its boundary directory holds a `mod.ts` that **exports**
its types:

```ts
// providers/hooks/mod.ts
import * as project from "@buldoz-dev/buldoz/provider";

export class Webhook extends project.Resource {
  static override fields = {
    url: project.input("string"),
    token: project.input("string", { sensitive: true, required: false }),
    hook_id: project.output("string", { identifier: true }),
  };

  async create(desired: project.Values, ctx: project.Context) {
    const response = await fetch("https://hooks.internal/hooks", {
      method: "POST",
      body: JSON.stringify(desired),
    });
    if (response.status === 429) throw new project.Throttled("slow down");
    return { hook_id: (await response.json()).id };
  }
  async read(identifier: project.Values, ctx: project.Context) {/* the values, or null when absent */}
  async update(
    identifier: project.Values,
    desired: project.Values,
    prior: project.Values,
    ctx: project.Context,
  ) {}
  async delete(identifier: project.Values, prior: project.Values, ctx: project.Context) {/* idempotent */}
}
```

```toml
# buldoz.toml
[providers]
hooks = { project = "providers/hooks", runtime = "deno", allow = { net = ["hooks.internal"] } }
```

- `runtime` defaults to `[project] runtime`; the project's `deno.json` maps `@buldoz-dev/buldoz/provider` and
  `@buldoz-dev/buldoz/provider-host` (the worker the engine runs). The program uses
  `b.providers.hooks.Webhook` (Python programs `buldoz.providers.hooks.Webhook`) with no provider declaration.
- Field types: `string`, `integer`, `number`, `boolean`, `object`, `array`, `any`;
  `project.input(type,
  {required, sensitive, default, createOnly, doc, tags})`,
  `project.output(type, {identifier, sensitive, doc})`. Statics: `schemaVersion` (with
  `upgrade(state, fromVersion)`), `ownership = "tags"` (one `tags: true` object input, `read` and `list`),
  `timeouts`, `createBeforeDestroy`, `description`. Without `read` the type is not observable; without
  `update` every change replaces. `new project.Secret(value)` marks an output sensitive.
- Errors: throw `project.Transient`, `Throttled`, `NotFound`, `Invalid`, `Forbidden`, …
  (`{ code, retryAfter }`); anything else is `Fatal` with its stack.
- **The worker is the provider process.** The engine runs `deno run <flags> @buldoz-dev/buldoz/provider-host`
  and talks to it like to any provider: the host does the go-plugin handshake (AutoMTLS with the engine's
  certificate) and serves the provider protocol over gRPC on a Unix socket, natively in Deno (`node:http2`, no
  other dependency). What the provider prints goes to the engine's log, its sensitive values `<redacted>`;
  what it prints while it serves an apply is tagged with that action (`[bdz:<tag>]`, when the engine asks with
  `action_tags`), so the engine shows it folded under the action even when several run at once.
- **Deny-all sandbox.** The worker runs with Deno's permission flags from `allow`: no network, processes, FFI
  or system information; reads of the boundary, its `code` dirs and its temp dir (`ctx.tmp`) only; writes to
  the temp dir only.
  `allow = { run = true, net = ["host"] | true, read = [paths], write = [paths],
  env = ["NAME", "PREFIX_*"] }`
  opens each. A refusal fails the operation naming the `allow` key; a project file imported from outside the
  boundary is refused at load (`ProviderImportOutsideBoundary`: move it in, or list its directory in `code`).
- **Environment: a variable passed is a variable readable.** The provider reads every variable the engine
  passes it — `pass_env` (e.g. `pass_env = ["HOOKS_TOKEN"]`) and `env` — without listing it again, plus
  `TMPDIR`. `allow.env` is for the variables the engine passes anyway but not for the provider (its allowlist:
  `HOME`, `PATH`, `LANG`, proxies…), readable only when named.
- **What the host itself needs**, besides `allow`: its socket (`--allow-net=unix:<worker>/plugin.sock`, and
  read/write of that path), its declaration file, and the three go-plugin variables — deleted and revoked
  before the provider's code loads.

## Commands (`bdz.Command`)

`Command` (`@buldoz-dev/buldoz/command`) runs a command at create, update and delete, through the provider
SDK's built-in project provider `buldoz:command` (engine spec 19 § bdz.Command). The built-in is
buldoz-python's and runs on Python whatever `[project] runtime` says; a Deno program declares it as is:

```toml
# buldoz.toml
[providers]
cmd = { project = "buldoz:command" } # allow.run is implied
```

```ts
import * as b from "@buldoz-dev/buldoz";
import { Command } from "@buldoz-dev/buldoz/command";

new Command("seed-db", {
  create: ["./ops/seed.sh", db.endpoint], // argv: run directly, no shell
  delete: "./ops/unseed.sh || true", // string: run with the interpreter (default ["/bin/sh", "-c"])
  environment: { PGPASSWORD: b.secretRef("ssm:/db/password") },
  dir: "ops",
  triggers: [schemaHash], // a change replaces the command (lifecycle.replace_on)
}, { additionalSecretOutputs: ["stdout"] });
```

It emits the node buldoz-python's `buldoz.command.Command` emits for the same program: in the namespace of the
one `buldoz:command` provider (several: pass `{ provider }`; none: `fe.no_provider` naming the line to add);
without `update` any change of an input replaces (the delete command, then the create command);
`additionalSecretOutputs: ["stdout"]` also hides the stream from the worker's log. `stdout` and `stderr` are
recorded (digests), not referencable (`fe.not_referencable`): a result the program needs is a data source.
**No callables**: a TypeScript function given as a command is refused at synth (`fe.invalid_value`) — there is
no Deno built-in host; a `{ call: "module:function" }` names a Python function of a `code` dir.
`b.providers.cmd.Command` is the raw registry class. In `testing.synth`, `builtins: { cmd: "command" }` marks
the registry as the engine does.

## Generated `.d.ts` stubs

`b.providers` is typed loosely by itself (classes built at runtime). `bdz sdk stubs` (engine ≥ F2) renders one
`.d.ts` per pinned registry under `typings/` — camelCase args and `Output` attributes, `set…`/`add…` methods,
required args, the namespace's `fn` functions — which augments this package's `ProviderRegistry`, and
`buldoz.d.ts` for `b.fn` (`BuiltinFunctions`). Load them in the program's `deno.json`:

```json
{ "compilerOptions": { "types": ["./typings/buldoz.d.ts", "./typings/fake.d.ts"] } }
```

## Testing

`@buldoz-dev/buldoz/testing` runs a program's synth in-process for unit tests — no engine, no sandbox, no
network — like buldoz-python's `buldoz.testing.synth`:

```ts
import { synth } from "@buldoz-dev/buldoz/testing";

const ir = await synth("./main.ts", {
  config: { stage: "test", "fake:region": "eu-west-3" },
  registries: { fake: "path/to/bundle" },
  known: { "src#Id": "tg-1" }, // values known at plan ("<address>#<dotted path>")
  stacks: { net: { exports: { prefix: "eu" } } },
  lock: "test/buldoz.lock", // answers lookups, data sources and inspected function results; a miss throws LockMiss
});
assertEquals(ir.resources[0].properties.Name, "test-orders");
```

`answers` takes the engine's language-neutral answer lists instead (the conformance cases' format). Autonames
stay unresolved; the IR is returned as plain data. A program calling `b.fn.*` needs the engine's built-in
bundle in `registries.buldoz` (its directory: `bdz` sends it in hello; the package does not ship it).

## Synth sandbox

The engine runs (06 § Process model, Deno):

```
deno run --quiet --no-prompt --cached-only --no-lock --seed=1
  --deny-net --deny-run --deny-ffi --deny-sys
  --allow-read=<program root>,<synth tmp>,<registry bundle dirs…>,/dev/fd/<in>
  --allow-write=<synth tmp>,/dev/fd/<out>
  --allow-env=BULDOZ_SYNTH_IN,BULDOZ_SYNTH_OUT,BULDOZ_SYNTH_TMP,BULDOZ_SYNTH_TRACEBACK
  --preload @buldoz-dev/buldoz/synth <entry>
```

in the program root, with a cleared environment (`PATH`, `DENO_DIR`, `NO_COLOR=1`, `DENO_NO_UPDATE_CHECK=1`
and the channel variables). The channel is two inherited pipes named by `BULDOZ_SYNTH_IN` (engine → program)
and `BULDOZ_SYNTH_OUT` (program → engine): Deno cannot use an inherited socket descriptor. The preloaded
runtime sends `hello`, the entry runs as the main module, and the IR is emitted when the event loop is empty.
Dependencies must already be in `DENO_DIR` (`--cached-only`: no download during synth); `--seed=1` makes
`Math.random` and `crypto.getRandomValues` repeatable.

## Development

Deno 2.9 (`curl -fsSL https://deno.land/install.sh | sh`).

```
deno task check     # type-check
deno task test      # the engine's front-end cases + the sandbox test
deno fmt && deno lint
deno task sync --from ../buldoz   # refresh vendor/ from a clean buldoz checkout (writes CONTRACTS_REV)
deno publish --dry-run            # what a release would publish to JSR (also a CI job)
```

Publishing: a published GitHub release runs `deno publish` through JSR's OIDC link
(`.github/workflows/publish.yml`); the version is `deno.json`'s.

`vendor/` holds byte-for-byte copies of the engine's contracts this repository needs (`vendor/SOURCES.json`):
the fake registry bundle and the language-neutral front-end cases (`conformance/fixtures/frontend-cases`).
`conformance/<case>/main.ts` is this front-end's program for each case; `tests/cases_test.ts` runs every case
in the Deno sandbox through a stand-in for the engine's synth host (`tests/host.ts`) and compares the IR (or
the error code) with the expected one. Cases this front-end cannot run are listed in `SKIPS` with the reason.
