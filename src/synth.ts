/**
 * Synth runtime, Deno (06 § Process model, Deno): the program's side of the
 * synth channel. The engine runs
 *
 *     deno run <sandbox flags> --preload @buldoz-dev/buldoz/synth <entry.ts>
 *
 * with `BULDOZ_SYNTH_IN` / `BULDOZ_SYNTH_OUT` naming the two ends of the
 * channel (channel.ts). Preloaded, this module runs before the entry:
 *
 * 1. it opens the channel and sends `hello`, keeping the engine's answer;
 * 2. the entry runs as Deno's main module (its static imports need no read
 *    permission, and the program shares this module's instances of the
 *    front-end through the import map);
 * 3. when the program is done (`beforeunload`: the event loop is empty, any
 *    top-level `await` settled), the IR is emitted if the program declared
 *    anything;
 * 4. an uncaught error (an `unhandledrejection` for a module's top-level
 *    code) becomes a structured `log` (level `error`, the origin of the
 *    user's line, the 12 § A7 `code`) and exit code 1.
 *
 * Exit codes, as the Python runtime: 0 the program returned, 1 it failed,
 * 2 bad invocation, 3 the engine closed the channel. A program Deno cannot
 * load (a syntax error, a missing module) fails before this module runs:
 * exit code 1 with Deno's message on stderr.
 */
import { PathChannel } from "./channel.ts";
import { BuldozError, RpcError } from "./errors.ts";
import { buildIR } from "./ir.ts";
import { originOfError, userFrames } from "./origin.ts";
import { program } from "./state.ts";

export { PROTOCOL_IR_VERSIONS, SYNTH_VERSION } from "./version.ts";
import { PROTOCOL_IR_VERSIONS, SYNTH_VERSION } from "./version.ts";

/** What the user reads when the program fails (12 § A7), its origin and code. */
export function failure(error: unknown): { message: string; origin: unknown; code?: string } {
  const code = error instanceof BuldozError || error instanceof RpcError ? error.code : undefined;
  if (error instanceof BuldozError && error.origin && error.origin.file !== "<unknown>") {
    const where = error.origin;
    const [first, ...rest] = error.bare.split("\n");
    const lines = [`${where.file}:${where.line}: ${first}`, ...rest];
    const callers = (where.stack ?? []).filter((f) => !(f.file === where.file && f.line === where.line));
    if (callers.length) {
      lines.push("  called from " + callers.reverse().map((f) => `${f.file}:${f.line}`).join(", "));
    }
    return { message: lines.join("\n"), origin: { file: where.file, line: where.line }, code };
  }
  const origin = originOfError(error);
  const err = error instanceof Error ? error : new Error(String(error));
  const frames = userFrames(err.stack);
  const body = frames.length
    ? "\n" + frames.map((f) => `    at ${f.file}:${f.line}:${f.column}`).join("\n")
    : "";
  const text = Deno.env.get("BULDOZ_SYNTH_TRACEBACK") === "1"
    ? String(err.stack)
    : `${err.name}: ${err.message}${body}`;
  return { message: text, origin: origin ? { file: origin.file, line: origin.line } : null, code };
}

function report(error: unknown): number {
  const state = program();
  if (error instanceof RpcError && error.code === "ChannelClosed") return 3;
  const { message, origin, code } = failure(error);
  try {
    state.channel!.request("log", { level: "error", message, origin, ...(code ? { code } : {}) });
  } catch {
    console.error(message);
  }
  return 1;
}

function emit(): void {
  const state = program();
  if (!state.armed || state.emitted !== null) return;
  const result = state.channel!.request("emit", { ir: buildIR() }) as { ir_hash?: string } | null;
  state.emitted = result?.ir_hash ?? "";
}

/** Set up the synth run; returns an exit code when it cannot start, else null. */
export function start(): number | null {
  let inPath: string | undefined, outPath: string | undefined;
  try {
    inPath = Deno.env.get("BULDOZ_SYNTH_IN");
    outPath = Deno.env.get("BULDOZ_SYNTH_OUT");
  } catch {
    // no --allow-env for them: not run by the engine
  }
  if (!inPath || !outPath) {
    console.error(
      "buldoz synth: no channel (BULDOZ_SYNTH_IN / BULDOZ_SYNTH_OUT); run by the engine, not directly",
    );
    return 2;
  }
  const state = program();
  const entry = new URL(Deno.mainModule);
  if (entry.protocol !== "file:") {
    console.error(`buldoz synth: the entry must be a local file, not ${entry.href}`);
    return 2;
  }
  state.entry = decodeURIComponent(entry.pathname);
  state.root = state.entry.slice(0, state.entry.lastIndexOf("/"));
  try {
    state.channel = new PathChannel(inPath, outPath);
  } catch (error) {
    console.error(`buldoz synth: cannot open the channel: ${(error as Error).message}`);
    return 2;
  }
  try {
    state.hello = state.channel.request("hello", {
      synth_version: SYNTH_VERSION,
      ir_versions: PROTOCOL_IR_VERSIONS,
    }) as typeof state.hello;
  } catch (error) {
    console.error(`buldoz synth: hello failed: ${(error as Error).message}`);
    return error instanceof RpcError && error.code === "ChannelClosed" ? 3 : 1;
  }
  let failed = false;
  globalThis.addEventListener("unhandledrejection", (event) => {
    event.preventDefault();
    failed = true;
    Deno.exit(report(event.reason));
  });
  globalThis.addEventListener("error", (event) => {
    event.preventDefault();
    failed = true;
    Deno.exit(report((event as ErrorEvent).error));
  });
  globalThis.addEventListener("beforeunload", () => {
    if (failed) return;
    try {
      emit();
    } catch (error) {
      failed = true;
      Deno.exit(report(error));
    }
  });
  return null;
}

const code = start();
if (code !== null) Deno.exit(code);
