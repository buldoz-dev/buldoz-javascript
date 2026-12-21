/**
 * A test stand-in for the engine's synth host (06): runs a program under
 * Deno with the engine's sandbox flags and answers the RPC channel from a
 * front-end case (`hello`, `lookup` from the case's lock file, `known` and
 * `stack_read` from its answers, `log`, `emit`).
 *
 * The engine passes the channel as two inherited pipes (`/dev/fd/<n>`);
 * `Deno.Command` cannot pass extra file descriptors, so this host uses two
 * FIFOs instead. The program's side (src/channel.ts) is the same.
 */
import { canonicalize, digest } from "../src/jcs.ts";

// deno-lint-ignore no-explicit-any
export type Json = any;

export const REPO = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

export interface CaseInput {
  hello: Json; // stack, project, config, previous_stacks
  mode?: string;
  registries: Record<string, { root: string; path: string }>;
  lock?: Json;
  answers?: Json;
}

export interface SynthResult {
  exitCode: number;
  ir: Json | null;
  logs: Json[];
  stderr: string;
  stdout: string;
  error: { code: string | null; message: string; origin: Json } | null;
}

/** The engine's Deno command line (06 § Process model, Deno), without the program arguments. */
export function sandboxFlags(
  opts: { root: string; tmp: string; reads: string[]; channelIn: string; channelOut: string },
): string[] {
  const read = [opts.root, opts.tmp, ...opts.reads, opts.channelIn];
  const write = [opts.tmp, opts.channelOut];
  for (const path of [...read, ...write]) {
    if (path.includes(",")) throw new Error(`a path with a comma cannot be a Deno permission: ${path}`);
  }
  return [
    "run",
    "--quiet",
    "--no-prompt",
    "--cached-only",
    "--no-lock",
    "--seed=1",
    "--deny-net",
    "--deny-run",
    "--deny-ffi",
    "--deny-sys",
    `--allow-read=${read.join(",")}`,
    `--allow-write=${write.join(",")}`,
    "--allow-env=BULDOZ_SYNTH_IN,BULDOZ_SYNTH_OUT,BULDOZ_SYNTH_TMP,BULDOZ_SYNTH_TRACEBACK",
  ];
}

async function readExactly(file: Deno.FsFile, n: number): Promise<Uint8Array | null> {
  const buf = new Uint8Array(n);
  let got = 0;
  while (got < n) {
    const read = await file.read(buf.subarray(got));
    if (read === null) return null;
    got += read;
  }
  return buf;
}

async function writeFrame(file: Deno.FsFile, value: Json): Promise<void> {
  const body = new TextEncoder().encode(JSON.stringify(value));
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length);
  frame.set(body, 4);
  let done = 0;
  while (done < frame.length) done += await file.write(frame.subarray(done));
}

class RpcFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function same(a: Json, b: Json): boolean {
  return canonicalize(a) === canonicalize(b);
}

/** A lock-backed answer (lookup, data) from the case's lock file. */
function locked(input: CaseInput, kind: string, args: Json): Json {
  const entries = input.lock?.entries ?? {};
  for (const key of Object.keys(entries).sort()) {
    const entry = entries[key];
    if (entry.kind === kind && same(entry.args, args)) {
      return { value: entry.value, lock_key: key };
    }
  }
  throw new RpcFailure("LockMiss", `${kind} ${JSON.stringify(args)} is not in the lock file`);
}

/** Answers one request as the engine's synth host would for this case. */
function answer(input: CaseInput, result: SynthResult, method: string, params: Json): Json {
  switch (method) {
    case "hello":
      return {
        ...input.hello,
        registries: input.registries,
        mode: input.mode ?? "strict",
      };
    case "log":
      result.logs.push(params);
      return null;
    case "lookup": {
      // `fn:`: a function result the program inspects (20 § Synth-time results)
      const kind = /^(lookup|fn):/.test(params.kind) ? params.kind : `lookup:${params.kind}`;
      return locked(input, kind, params.args ?? {});
    }
    case "data":
      // the real engine runs the worker on a miss; this host is lock-only (strict)
      return locked(input, `data:${params.name}`, params.args ?? {});
    case "known": {
      for (const item of input.answers?.known ?? []) {
        if (item.params.address === params.address && same(item.params.path, params.path)) return item.result;
      }
      return { unknown: "not given by the case" };
    }
    case "stack_read": {
      for (const item of input.answers?.stack_read ?? []) if (same(item.params, params)) return item.result;
      throw new RpcFailure("LookupFailed", `no stack_read answer for ${JSON.stringify(params)}`);
    }
    case "emit":
      if (result.ir !== null) throw new RpcFailure("AlreadyEmitted", "emit was already called");
      result.ir = params.ir;
      return { ir_hash: digest(params.ir) };
    default:
      throw new RpcFailure("InvalidArgs", `${method} is not served by the test host`);
  }
}

/** Run `entry` (a file of the program root) in the Deno synth sandbox, answering from `input`. */
export async function synth(entry: string, input: CaseInput): Promise<SynthResult> {
  const root = entry.slice(0, entry.lastIndexOf("/"));
  const tmp = await Deno.makeTempDir({ prefix: "bdz-synth-" });
  const channelIn = `${tmp}/in`; // engine -> program
  const channelOut = `${tmp}/out`; // program -> engine
  const fifo = await new Deno.Command("mkfifo", { args: [channelIn, channelOut] }).output();
  if (!fifo.success) throw new Error(`mkfifo failed: ${new TextDecoder().decode(fifo.stderr)}`);
  const synthTmp = `${tmp}/work`;
  await Deno.mkdir(synthTmp);
  const reads = Object.values(input.registries).map((r) => r.path);
  const home = Deno.env.get("HOME") ?? "";
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      ...sandboxFlags({ root, tmp: synthTmp, reads, channelIn, channelOut }),
      "--preload",
      "@buldoz-dev/buldoz/synth",
      entry,
    ],
    cwd: root,
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      DENO_DIR: Deno.env.get("DENO_DIR") ?? `${home}/.cache/deno`,
      DENO_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      BULDOZ_SYNTH_IN: channelIn,
      BULDOZ_SYNTH_OUT: channelOut,
      BULDOZ_SYNTH_TMP: synthTmp,
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const output = child.output();
  const result: SynthResult = { exitCode: -1, ir: null, logs: [], stderr: "", stdout: "", error: null };

  // Opening a FIFO blocks until the other side opens it: if the program dies first, open its ends here.
  const opened = Promise.all([Deno.open(channelIn, { write: true }), Deno.open(channelOut, { read: true })]);
  const first = await Promise.race([opened, output]);
  let toProgram: Deno.FsFile, fromProgram: Deno.FsFile;
  if (Array.isArray(first)) {
    [toProgram, fromProgram] = first;
  } else {
    const unblock = await Promise.all([
      Deno.open(channelIn, { read: true }),
      Deno.open(channelOut, { write: true }),
    ]);
    [toProgram, fromProgram] = await opened;
    unblock.forEach((f) => f.close());
  }

  try {
    for (;;) {
      const header = await readExactly(fromProgram, 4);
      if (header === null) break;
      const length = new DataView(header.buffer).getUint32(0);
      const body = await readExactly(fromProgram, length);
      if (body === null) break;
      const request = JSON.parse(new TextDecoder().decode(body));
      let reply: Json;
      try {
        reply = { id: request.id, result: answer(input, result, request.method, request.params ?? {}) };
      } catch (error) {
        if (!(error instanceof RpcFailure)) throw error;
        reply = { id: request.id, error: { code: error.code, message: error.message } };
      }
      await writeFrame(toProgram, reply);
    }
  } finally {
    toProgram.close();
    fromProgram.close();
  }
  const done = await output;
  result.exitCode = done.code;
  result.stdout = new TextDecoder().decode(done.stdout);
  result.stderr = new TextDecoder().decode(done.stderr);
  await Deno.remove(tmp, { recursive: true });

  // The engine's reading of the run (06): an error log, a clean exit without emit (NoEmit), or the IR.
  const errors = result.logs.filter((l) => l.level === "error");
  if (result.exitCode !== 0 || errors.length) {
    const last = errors[errors.length - 1];
    result.error = last
      ? { code: last.code ?? null, message: last.message, origin: last.origin ?? null }
      : { code: null, message: result.stderr, origin: null };
  } else if (result.ir === null) {
    result.error = { code: "NoEmit", message: "the program returned without emitting an IR", origin: null };
  }
  return result;
}
