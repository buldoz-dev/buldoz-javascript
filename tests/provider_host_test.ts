/**
 * The worker host of a Deno project provider (engine spec 19 § The worker, PP5), started with the engine's
 * command line (tests/worker.ts): the go-plugin handshake and AutoMTLS, the go-plugin services, the provider
 * protocol (`buldoz.v1`, tfplugin6 `UpgradeResourceState`) with buldoz-python's host semantics, the refusals
 * naming the `allow` key, the import boundary, the redacted output and the variables the provider may read.
 */
import { canonicalize } from "../src/jcs.ts";
import * as m from "../src/host/messages.ts";
import type { Message, Schema } from "../src/host/protobuf.ts";
import { PROVIDERS, startWorker, type Worker } from "./worker.ts";

const SAMPLE = `${PROVIDERS}/sample`;
const EXT = "/buldoz.v1.Extension/";
const enc = new TextEncoder();
const dec = new TextDecoder();

function expect(actual: unknown, wanted: unknown): void {
  if (canonicalize(actual) !== canonicalize(wanted)) {
    throw new Error(`got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}`);
  }
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function jv(value: unknown): Message {
  return { json: enc.encode(JSON.stringify(value)) };
}

function json(value: Message | undefined): unknown {
  return value && value.json.length ? JSON.parse(dec.decode(value.json)) : null;
}

async function started(boundary = SAMPLE, options: Parameters<typeof startWorker>[1] = {}): Promise<Worker> {
  const worker = await startWorker(boundary, options);
  const line = await worker.handshake();
  if (line === null) {
    const { stderr } = await worker.wait();
    throw new Error(`no handshake: ${stderr}`);
  }
  return worker;
}

async function unary(worker: Worker, rpc: string, request: Message): Promise<Message> {
  const schemas: Record<string, [Schema, Schema]> = {
    Describe: [m.DescribeRequest, m.DescribeResponse],
    WhoAmI: [m.WhoAmIRequest, m.WhoAmIResponse],
    Apply: [m.ApplyRequest, m.OperationResult],
    Identify: [m.IdentifyRequest, m.IdentifyResponse],
    Import: [m.ImportRequest, m.ImportResponse],
  };
  const [req, res] = schemas[rpc];
  const reply = await worker.call(`${EXT}${rpc}`, req, res, request);
  check(reply.status === 0, `${rpc}: status ${reply.status} ${reply.message}`);
  return reply.responses[0];
}

function create(type: string, desired: Message, extra: Message = {}): Message {
  return { phase: 4, op: m.OP_CREATE, type, desired: jv(desired), ...extra };
}

Deno.test("worker: handshake, AutoMTLS, health and Shutdown (go-plugin)", async () => {
  const worker = await startWorker(SAMPLE);
  const line = await worker.handshake();
  check(line !== null, "no handshake line");
  const [core, version, network, address, protocol, cert] = line!;
  expect([core, version, network, address, protocol], [
    "1",
    "6",
    "unix",
    `${worker.dir}/plugin.sock`,
    "grpc",
  ]);
  check(/^[A-Za-z0-9+/]+$/.test(cert), "the certificate is base64 without padding (Go's RawStdEncoding)");
  const health = await worker.call(
    "/grpc.health.v1.Health/Check",
    m.HealthCheckRequest,
    m.HealthCheckResponse,
    {
      service: "plugin",
    },
  );
  expect([health.status, health.responses[0].status], [0, m.SERVING]);
  const unknown = await worker.call("/buldoz.v1.Extension/Nope", {}, {}, {});
  expect(unknown.status, 12); // UNIMPLEMENTED
  const { code, stderr } = await worker.shutdown();
  expect(code, 0);
  check(!stderr.includes("ERROR"), stderr);
});

Deno.test("worker: a client without the engine's certificate is refused", async () => {
  const worker = await startWorker(SAMPLE, { present: false });
  await worker.handshake();
  let refused = false;
  try {
    const reply = await worker.call(
      "/grpc.health.v1.Health/Check",
      m.HealthCheckRequest,
      m.HealthCheckResponse,
      {},
    );
    refused = reply.status !== 0;
  } catch {
    refused = true;
  }
  check(refused, "a client without certificate was served");
  worker.process.kill();
  await worker.wait();
});

Deno.test("worker: not started by the engine (no magic cookie), it says so and exits 1", async () => {
  const worker = await startWorker(SAMPLE, { cookie: false });
  expect(await worker.handshake(), null);
  const { code, stderr } = await worker.wait();
  expect(code, 1);
  check(stderr.startsWith("This binary is a plugin."), stderr);
});

Deno.test("worker: Describe and WhoAmI (the Python host's answers)", async () => {
  const worker = await started();
  try {
    const described = await unary(worker, "Describe", {});
    expect(Object.keys(described.types).sort(), ["probe:Item", "probe:Probe"]);
    const probe = json(described.types["probe:Probe"].entry) as Message;
    expect([probe.schema_version, probe.observe.selectors], [2, []]); // no read: not observable
    check(described.types["probe:Probe"].registry_entry_hash.startsWith("sha256:"), "entry hash");
    expect([described.kind, described.contract, described.concurrency.max_inflight], ["probe", 1, 8]);
    expect(described.pid_format, "probe/<type>/<JCS of the identifier>");
    expect(described.ownership_codec.keys.managed_by, "buldoz:managed-by");
    expect(described.capabilities.observe_progress, true); // 05 § observe, silence timeout
    const who = await unary(worker, "WhoAmI", { phase: 2 });
    expect([who.principal, who.identity, who.ownership_codec.value_max], ["project:probe", {}, 256]);
    const credentials = await worker.call(`${EXT}UpdateCredentials`, {}, {}, {});
    expect(credentials.status, 12);
    const poll = await worker.call(`${EXT}Poll`, m.PollRequest, m.OperationResult, { type: "probe:Probe" });
    expect([poll.responses[0].error.class, poll.responses[0].error.raw.code], [
      m.ERROR_CLASSES.Invalid,
      "NotServed",
    ]);
  } finally {
    await worker.shutdown();
  }
});

Deno.test("worker: Apply create runs on a fresh instance; Secret outputs are marked; ctx", async () => {
  const worker = await started();
  try {
    const done = (await unary(worker, "Apply", create("probe:Probe", { action: "none" }))).done;
    expect([done.pid, json(done.identifier), json(done.properties.value)], [
      'probe/probe:Probe/{"probe_id":"p-none"}',
      { probe_id: "p-none" },
      { action: "none", probe_id: "p-none" },
    ]);
    expect(Deno.readTextFileSync(`${worker.tmp}/scratch`), "none"); // the worker's temp dir is writable
    const secret =
      (await unary(worker, "Apply", create("probe:Probe", { action: "secret", password: "pw-1234" })))
        .done;
    // a sensitive input is left out of the answer; an output returned as project.Secret is marked sensitive
    expect(json(secret.properties.value), { action: "secret", probe_id: "p-secret", token: "tok-123456" });
    expect(secret.properties.sensitive_paths, [{
      steps: [{ attribute_name: "token", element_key_string: "", element_key_int: 0 }],
    }]);
    const deadline = { seconds: Date.UTC(2026, 11, 21, 10) / 1000, nanos: 0 };
    const context = (await unary(
      worker,
      "Apply",
      create("probe:Probe", { action: "context" }, {
        backend: { backend_id: "probe.default", config: jv({ endpoint: "e" }) },
        deadline,
      }),
    )).done;
    expect(JSON.parse((json(context.properties.value) as Message).token), {
      phase: "apply",
      config: { endpoint: "e" },
      deadline: "2026-12-21T10:00:00.000Z",
      kind: "probe",
      type: "probe:Probe",
      tmp: worker.tmp,
    });
  } finally {
    await worker.shutdown();
  }
});

Deno.test("worker: errors keep their 05 class; anything else is Fatal, redacted, with its stack", async () => {
  const worker = await started();
  try {
    const throttled = (await unary(worker, "Apply", create("probe:Probe", { action: "throttled" }))).error;
    expect([throttled.class, throttled.message, throttled.raw.code, throttled.retry_after.seconds], [
      m.ERROR_CLASSES.Throttled,
      "slow down",
      "TooFast",
      3,
    ]);
    const boom =
      (await unary(worker, "Apply", create("probe:Probe", { action: "boom", password: "hunter2-x" })))
        .error;
    expect([boom.class, boom.raw.code], [m.ERROR_CLASSES.Fatal, "ProviderException"]);
    check(
      boom.message.startsWith("probe:Probe.create raised RangeError: boom <redacted>\n    at "),
      boom.message,
    );
    const unknown = await worker.call(
      `${EXT}Apply`,
      m.ApplyRequest,
      m.OperationResult,
      create("probe:Nope", {}),
    );
    expect([unknown.status, unknown.message], [3, "unknown type 'probe:Nope'"]); // INVALID_ARGUMENT
    const update = (await unary(worker, "Apply", { ...create("probe:Probe", {}), op: m.OP_UPDATE })).error;
    expect(update.raw.code, "NoUpdate"); // no update: every input is create_only
  } finally {
    await worker.shutdown();
  }
});

Deno.test("worker: observe, identify, import and tags (an observable tags type)", async () => {
  const worker = await started();
  try {
    const markers = { "buldoz:managed-by": "store", "buldoz:stack": "dev", "buldoz:address": "a" };
    const made = (await unary(
      worker,
      "Apply",
      create("probe:Item", { name: "a", labels: { team: "x" } }, {
        ownership_tags: markers,
      }),
    )).done;
    expect(json(made.properties.value), { name: "a", labels: { team: "x", ...markers }, item_id: "i-1" });
    const batch = await worker.call(`${EXT}ObserveBatch`, m.ObserveBatchRequest, m.ObserveBatchResponse, {
      phase: 2,
      requests: [
        {
          request_id: 1,
          type: "probe:Item",
          by_ids: { identifiers: [jv({ item_id: "i-1" }), jv({ item_id: "i-9" })] },
        },
        { request_id: 2, type: "probe:Item", by_owner: { encoded_store_id: "store", encoded_stack: "dev" } },
        { request_id: 3, type: "probe:Item", by_owner: { encoded_store_id: "store", encoded_stack: "prod" } },
        { request_id: 4, type: "probe:Probe", by_ids: { identifiers: [jv({ probe_id: "p" })] } },
      ],
    });
    expect(batch.status, 0);
    const summary = batch.responses.map((r) =>
      r.observation
        ? [
          r.request_id,
          "observation",
          r.observation.pid,
          r.observation.via,
          r.observation.tags["buldoz:stack"],
        ]
        : r.absent
        ? [r.request_id, "absent", json(r.absent.identifier)]
        : r.partial
        ? [r.request_id, "partial", r.partial.error.raw.code]
        : r.progress
        ? [r.request_id, "progress", r.progress.steps]
        : [r.request_id, "done"]
    );
    expect(summary, [
      [1, "progress", 1], // a Progress after each call of the project's code that answered
      [1, "observation", 'probe/probe:Item/{"item_id":"i-1"}', m.VIA_BULK, "dev"],
      [1, "absent", { item_id: "i-9" }],
      [1, "done"],
      [2, "progress", 1],
      [2, "observation", 'probe/probe:Item/{"item_id":"i-1"}', m.VIA_BULK, "dev"],
      [2, "done"],
      [3, "progress", 1],
      [3, "done"],
      [4, "partial", "NotObservable"], // no read: never observed
      [4, "done"],
    ]);

    // update: a put-style tag write keeps foreign keys, drops the owned ones the program removed
    const observed = { name: "a", labels: { team: "x", foreign: "kept", ...markers }, item_id: "i-1" };
    const updated = (await unary(worker, "Apply", {
      phase: 4,
      op: m.OP_UPDATE,
      type: "probe:Item",
      identifier: jv({ item_id: "i-1" }),
      desired: jv({ name: "b", labels: {} }),
      prior: {
        applied: jv({ name: "a", labels: { team: "x" } }),
        observed: jv(observed),
        owned_tags: ["team"],
      },
      ownership_tags: markers,
    })).done;
    expect(json(updated.properties.value), {
      name: "b",
      labels: { foreign: "kept", ...markers },
      item_id: "i-1",
    });

    const plan = await unary(worker, "Identify", {
      type: "probe:Item",
      mode: m.MODE_PLAN,
      desired: jv({ name: "c" }),
    });
    check(plan.unknown_until_create !== undefined, "provider-assigned identity: unknown until create");
    const recovered = await unary(worker, "Identify", {
      phase: 2,
      type: "probe:Item",
      mode: 2,
      ownership_tags: markers,
    });
    expect(json(recovered.found.identifier), { item_id: "i-1" });
    const bad = await unary(worker, "Identify", { type: "probe:Item", mode: 2, pid_expected: "other/x/{}" });
    expect(bad.error.raw.code, "BadPid");
    const imported = await unary(worker, "Import", {
      type: "probe:Item",
      identifier: jv({ item_id: "i-1" }),
    });
    expect([imported.observation.via, json(imported.observation.properties.value)], [m.VIA_READ, {
      name: "b",
      labels: { foreign: "kept", ...markers },
      item_id: "i-1",
    }]);
    const gone = await unary(worker, "Import", { type: "probe:Item", identifier: jv({ item_id: "i-9" }) });
    expect(gone.error.class, m.ERROR_CLASSES.NotFound);
    const deleted = (await unary(worker, "Apply", {
      phase: 4,
      op: m.OP_DELETE,
      type: "probe:Item",
      identifier: jv({ item_id: "i-1" }),
    })).done;
    expect(deleted.pid, 'probe/probe:Item/{"item_id":"i-1"}');
  } finally {
    await worker.shutdown();
  }
});

Deno.test("worker: UpgradeResourceState (19 § State)", async () => {
  const worker = await started();
  const upgrade = async (type: string, version: number, state: unknown) =>
    (await worker.call(
      "/tfplugin6.Provider/UpgradeResourceState",
      m.UpgradeResourceStateRequest,
      m.UpgradeResourceStateResponse,
      { type_name: type, version, raw_state: { json: enc.encode(JSON.stringify(state)) } },
    )).responses[0];
  try {
    const upgraded = await upgrade("probe:Probe", 1, { action: "a" });
    expect(JSON.parse(dec.decode(upgraded.upgraded_state.json)), { action: "a", upgraded_from: 1 });
    const current = await upgrade("probe:Probe", 2, { action: "a" });
    expect(JSON.parse(dec.decode(current.upgraded_state.json)), { action: "a" }); // as it is
    const newer = await upgrade("probe:Probe", 3, {});
    expect([newer.diagnostics[0].severity, newer.diagnostics[0].summary], [1, "Invalid: StateNewerThanCode"]);
    expect((await upgrade("probe:Nope", 1, {})).diagnostics[0].summary, "Invalid: UnknownResourceType");
    expect((await upgrade("probe:Item", 0, {})).diagnostics[0].summary, "Invalid: NoUpgrade");
  } finally {
    await worker.shutdown();
  }
});

Deno.test("worker: the provider's output goes to stderr, its sensitive values redacted (19 § Secrets)", async () => {
  const worker = await started();
  await unary(worker, "Apply", create("probe:Probe", { action: "secret" })); // returns tok-123456 as a Secret
  await unary(
    worker,
    "Apply",
    create("probe:Probe", { action: "print", target: "tok-123456", password: "pw-98765" }),
  );
  const { stderr } = await worker.shutdown();
  check(stderr.includes("printing <redacted> and <redacted>"), stderr);
  check(stderr.includes("INFO buldoz.project.probe: logging <redacted>"), stderr);
  check(!stderr.includes("tok-123456") && !stderr.includes("pw-98765"), stderr);
});

/** The lines tagged `tag` (prefix removed) and the positions of its end lines, in `lines`. */
function tagged(lines: string[], tag: string): { text: string[]; at: number[]; ends: number[] } {
  const prefix = `[bdz:${tag}] `;
  const out = { text: [] as string[], at: [] as number[], ends: [] as number[] };
  lines.forEach((line, i) => {
    if (line === `[bdz:${tag}]`) out.ends.push(i);
    else if (line.startsWith(prefix)) {
      out.text.push(line.slice(prefix.length));
      out.at.push(i);
    }
  });
  return out;
}

Deno.test("worker: action tags — each Apply's lines carry its tag, then its end line (19 § The worker)", async () => {
  const worker = await started(SAMPLE, { actionTags: true });
  const chatty = (target: string, token: string) =>
    unary(worker, "Apply", create("probe:Probe", { action: "chatty", target }, { client_token: token }));
  // concurrent: slow's wait straddles quick's whole call
  const [slow, quick] = await Promise.all([
    chatty("slow:300", "tok-slow-0123456789abcdef"),
    chatty("quick:10", "tok-quick"),
  ]);
  expect([slow.done.pid, quick.done.pid], [
    'probe/probe:Probe/{"probe_id":"p-chatty"}',
    'probe/probe:Probe/{"probe_id":"p-chatty"}',
  ]);
  const failed = (await chatty("fail:0", "tok-fail")).error; // an error answer ends its call too
  expect(failed.raw.code, "Invalid");
  await chatty("untagged:0", ""); // no client token: no tag, no end line
  await chatty("unsafe:0", "tok with spaces"); // not [0-9A-Za-z_-]: untagged
  const { stderr } = await worker.shutdown();
  const lines = stderr.split("\n");
  const said = (label: string) => [
    `${label} first`,
    `${label} second`,
    `${label} third`,
    `INFO buldoz.project.probe: ${label} logged`,
  ];
  const calls = { slow: "tok-slow-0123456", quick: "tok-quick", fail: "tok-fail" }; // 16 characters at most
  for (const [label, tag] of Object.entries(calls)) {
    const { text, at, ends } = tagged(lines, tag);
    expect(text, said(label));
    check(
      ends.length === 1 && at.every((i) => i < ends[0]),
      `${tag}: one end line, after its lines\n${stderr}`,
    );
  }
  // the calls overlapped, and each line kept its own call's tag
  const slowLines = tagged(lines, calls.slow);
  const quickEnd = tagged(lines, calls.quick).ends[0];
  check(slowLines.at[0] < quickEnd && quickEnd < slowLines.at[1], `not interleaved:\n${stderr}`);
  for (const label of ["untagged", "unsafe"]) {
    for (const line of said(label)) check(lines.includes(line), `${line} missing or tagged:\n${stderr}`);
  }
  check(lines.filter((l) => l.startsWith("[bdz:")).length === 15, stderr); // 3 × (4 lines + 1 end)
});

Deno.test("worker: without action_tags in the declaration, no line is tagged", async () => {
  const worker = await started();
  await unary(
    worker,
    "Apply",
    create("probe:Probe", { action: "chatty", target: "plain:0" }, { client_token: "tok-plain" }),
  );
  const { stderr } = await worker.shutdown();
  check(
    stderr.includes("plain first\n") && stderr.includes("INFO buldoz.project.probe: plain logged"),
    stderr,
  );
  check(!stderr.includes("[bdz:"), stderr);
});

Deno.test("worker: deny-all refusals name the allow key (19 § Allowances); declared ones pass", async () => {
  const outside = await Deno.makeTempDir({ prefix: "bdz-outside-" });
  Deno.writeTextFileSync(`${outside}/in`, "x");
  const cases: [string, string, string][] = [
    ["run", "", "`allow = { run = true }`"],
    ["net", "http://hooks.invalid/", "`allow.net`"],
    ["write", `${outside}/file`, "`allow.write`"],
    ["read", `${outside}/in`, "`allow.read`"],
    ["env", "HOOKS_TOKEN", "`allow.env`"],
    ["env", "PLUGIN_CLIENT_CERT", "`allow.env`"], // the host's own variables: gone before the provider loads
  ];
  const denied = await started(SAMPLE, { passed: { PASSED_TOKEN: "t-1" } });
  try {
    for (const [action, target, key] of cases) {
      const error = (await unary(denied, "Apply", create("probe:Probe", { action, target }))).error;
      check(
        error?.class === m.ERROR_CLASSES.Fatal && error.raw.code === "PermissionError" &&
          error.message.startsWith(
            "probe:Probe.create raised PermissionError: buldoz project provider probe: ",
          ) &&
          error.message.includes(key) && error.message.includes("on [providers] probe in buldoz.toml"),
        `${action} ${target}: ${JSON.stringify(error)}`,
      );
    }
    // a variable the engine passes is readable without allow.env (19 § Allowances)
    const passed =
      (await unary(denied, "Apply", create("probe:Probe", { action: "env", target: "PASSED_TOKEN" })))
        .done;
    expect((json(passed.properties.value) as Message).token, "t-1");
  } finally {
    await denied.shutdown();
  }
  const allowed = await started(SAMPLE, {
    allow: { run: true, write: [outside], read: [outside], env: ["HOOKS_*"] },
  });
  try {
    for (const [action, target] of cases.filter(([a, t]) => a !== "net" && t !== "PLUGIN_CLIENT_CERT")) {
      const reply = await unary(allowed, "Apply", create("probe:Probe", { action, target }));
      check(reply.done !== undefined, `${action}: ${JSON.stringify(reply.error)}`);
    }
    expect(Deno.readTextFileSync(`${outside}/file`), "x");
  } finally {
    await allowed.shutdown();
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("worker: a project file outside the boundary is refused at load (19 § Import boundary)", async () => {
  const worker = await startWorker(`${PROVIDERS}/leaky`, { kind: "leaky" });
  expect(await worker.handshake(), null);
  const { code, stderr } = await worker.wait();
  expect(code, 2);
  expect(
    stderr.trim(),
    "@buldoz-dev/buldoz/provider-host: project provider leaky: leaky/mod.ts imports shared/prefix.ts, a project " +
      "file outside its boundary (leaky): ProviderImportOutsideBoundary — the fingerprint covers the boundary " +
      'only. Move it into leaky, or list its directory in `code` (code = ["shared"]) on [providers] leaky ' +
      "(19 § Import boundary)",
  );
});
