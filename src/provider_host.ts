/**
 * The Deno worker of a project provider (engine spec `19-project-providers.md`
 * § The worker, § Allowances): the provider process itself. The engine runs
 *
 *     deno run --quiet --no-prompt --cached-only --no-lock --config=<project deno.json>
 *       --deny-ffi --deny-sys  (--deny-run | --allow-run)
 *       --allow-net=unix:<worker>/plugin.sock[,<allow.net hosts…>]   (--allow-net with net = true)
 *       --allow-read=<worker>/plugin.sock,<worker>/tmp,<declaration>,<boundary>,<code dirs…>[,<allow.read…>]
 *       --allow-write=<worker>/plugin.sock,<worker>/tmp[,<allow.write…>]
 *       --allow-env=TF_PLUGIN_MAGIC_COOKIE,PLUGIN_PROTOCOL_VERSIONS,PLUGIN_CLIENT_CERT,TMPDIR,
 *                   <the variables the engine passes (pass_env, env)…>[,<allow.env…>]
 *       @buldoz-dev/buldoz/provider-host <declaration.json> <worker>
 *
 * and talks to it like to any provider: the go-plugin handshake (magic
 * cookie, protocol version 6, AutoMTLS with the engine's certificate from
 * `PLUGIN_CLIENT_CERT` and a fresh P-256 one of the worker's, announced on
 * stdout), then gRPC over the Unix socket `<worker>/plugin.sock`: health,
 * `plugin.GRPCController` (Shutdown), `plugin.GRPCStdio`, `plugin.GRPCBroker`,
 * `buldoz.v1.Extension` and tfplugin6 `UpgradeResourceState` (`host/project.ts`).
 *
 * What the host itself needs beyond the provider's allowances is exactly the
 * socket (`net` for `unix:<path>`, `read`/`write` of that one path), the
 * declaration file (`read`) and the three go-plugin variables (`env`). It
 * reads them first, then deletes the variables from its environment and
 * revokes its permission to read them, before any provider code runs. The
 * engine's other variables are readable when it passes them (`pass_env`,
 * `env`) or `allow.env` names them; `TMPDIR` (the worker's temp dir) always.
 *
 * Before the boundary's `mod.ts` is imported, the console writes to stderr
 * (stdout carries the handshake line only) through a redactor: every
 * sensitive value an operation received or returned is `<redacted>` in what
 * the provider prints (19 § Secrets). The engine captures stderr as log lines.
 * With `"action_tags": true` in the declaration, the lines printed while an
 * `Apply` is served carry its tag and its end line precedes the answer
 * (`host/tags.ts`, 19 § The worker): the engine folds them under the action.
 * A module outside the read allowance (a project file outside the boundary
 * and its `code` dirs) is refused by Deno; the host names it
 * `ProviderImportOutsideBoundary` (19 § Import boundary) and exits.
 */
import { format } from "node:util";
import { type Method, RpcError, Server, Status } from "./host/grpc.ts";
import * as m from "./host/messages.ts";
import { ProjectProvider, refusal, REFUSED, SecretValues } from "./host/project.ts";
import { ActionTags } from "./host/tags.ts";
import { generateCertificate, rawBase64 } from "./host/x509.ts";
import { compileEntries, isResourceClass, type Log, ProjectError, type ResourceClass } from "./provider.ts";

const NAME = "@buldoz-dev/buldoz/provider-host";
const MAGIC_COOKIE_KEY = "TF_PLUGIN_MAGIC_COOKIE";
const MAGIC_COOKIE_VALUE = "d602bf8f470bc67ca7faa0386276bbdd4330efaf76d1a219cb4d6991ca9872b2";
const CORE_PROTOCOL_VERSION = 1;
const APP_PROTOCOL_VERSIONS = [6];
/** The go-plugin variables the host reads, then removes from its environment. */
export const HOST_VARIABLES = [MAGIC_COOKIE_KEY, "PLUGIN_PROTOCOL_VERSIONS", "PLUGIN_CLIENT_CERT"] as const;
const ENTRY_FILES = ["mod.ts", "mod.js", "mod.mts", "mod.mjs"];
const EXIT_TIMEOUT_MS = 10_000;
const NOT_A_PLUGIN = "This binary is a plugin. These are not meant to be executed directly.\n" +
  "Please execute the program that consumes these plugins, which will\n" +
  "load any plugins automatically\n";

interface Declaration {
  kind: string;
  project: string;
  code: string[];
  root: string;
  actionTags: boolean;
}

class Refused extends Error {}

// --------------------------------------------------------------------------- output

const encoder = new TextEncoder();

function writeAll(file: { writeSync(p: Uint8Array): number }, text: string): void {
  const data = encoder.encode(text);
  let done = 0;
  while (done < data.length) done += file.writeSync(data.subarray(done));
}

/** The console of the provider: stderr, redacted, tagged while it serves an `Apply` (module doc). */
function redirectConsole(secrets: SecretValues, tags: ActionTags): void {
  const write = (...args: unknown[]) =>
    writeAll(Deno.stderr, tags.prefix(secrets.redact(format(...args)) + "\n"));
  const target = console as unknown as Record<string, unknown>;
  for (const name of ["log", "info", "debug", "warn", "error", "trace"]) target[name] = write;
}

function logFor(kind: string): Log {
  const write = (level: string) => (message: string) =>
    console.error(`${level} buldoz.project.${kind}: ${message}`);
  return { debug: write("DEBUG"), info: write("INFO"), warning: write("WARNING"), error: write("ERROR") };
}

// --------------------------------------------------------------------------- environment

function env(name: string): string | undefined {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined; // not granted: as unset
  }
}

/** The host's go-plugin variables, then gone from the environment and from what the provider may read. */
function takeHostVariables(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of HOST_VARIABLES) {
    out[name] = env(name);
    try {
      Deno.env.delete(name);
      Deno.permissions.revokeSync({ name: "env", variable: name });
    } catch {
      // not granted in the first place
    }
  }
  return out;
}

function negotiate(offered: string | undefined): number | null {
  if (!offered) return Math.max(...APP_PROTOCOL_VERSIONS);
  const client = [
    ...new Set(offered.split(",").map((v) => v.trim()).filter((v) => /^\d+$/.test(v)).map(Number)),
  ]
    .sort((a, b) => b - a);
  return client.find((v) => APP_PROTOCOL_VERSIONS.includes(v)) ?? null;
}

// --------------------------------------------------------------------------- loading the provider

function under(path: string, base: string): boolean {
  const b = base.replace(/\/+$/, "");
  return path === b || path.startsWith(b + "/");
}

function relative(path: string, root: string): string {
  return under(path, root) ? path.slice(root.replace(/\/+$/, "").length + 1) || "." : path;
}

function dirname(path: string): string {
  const at = path.lastIndexOf("/");
  return at <= 0 ? "/" : path.slice(0, at);
}

function fromFileUrl(text: string): string {
  try {
    return decodeURIComponent(new URL(text).pathname);
  } catch {
    return text;
  }
}

/** The first `file://` frame of a stack: the module that did the import. */
function importerOf(error: Error): string | null {
  for (const line of String(error.stack ?? "").split("\n")) {
    const match = /(file:\/\/[^\s)]+?):\d+:\d+/.exec(line);
    if (match) return fromFileUrl(match[1]);
  }
  return null;
}

/** 19 § Import boundary: a refused read of a project file at import, explained. */
function boundaryMessage(declaration: Declaration, error: Error): string | null {
  const match = REFUSED.exec(error.message);
  if (!match || match[1] !== "read") return null;
  const file = match[2];
  const { kind, root, project } = declaration;
  if (!under(file, root)) return null;
  const importer = importerOf(error);
  const where = importer ? relative(importer, root) : "the provider";
  const boundary = relative(project, root);
  const directory = relative(dirname(file), root);
  return `project provider ${kind}: ${where} imports ${relative(file, root)}, a project file outside its ` +
    `boundary (${boundary}): ProviderImportOutsideBoundary — the fingerprint covers the boundary only. ` +
    `Move it into ${boundary}, or list its directory in \`code\` (code = ["${directory}"]) on [providers] ` +
    `${kind} (19 § Import boundary)`;
}

function readDeclaration(path: string): Declaration {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(Deno.readTextFileSync(path));
  } catch (error) {
    throw new Refused(`cannot read declaration ${path}: ${(error as Error).message}`);
  }
  for (const key of ["kind", "project", "root"]) {
    if (typeof parsed[key] !== "string" || !parsed[key]) {
      throw new Refused(`declaration ${path} lacks '${key}'`);
    }
  }
  if (parsed.runtime !== undefined && parsed.runtime !== "deno") {
    throw new Refused(`declaration ${path} is for the ${parsed.runtime} runtime, not deno`);
  }
  return {
    kind: parsed.kind as string,
    project: parsed.project as string,
    root: parsed.root as string,
    code: Array.isArray(parsed.code) ? parsed.code.map(String) : [],
    actionTags: parsed.action_tags === true,
  };
}

function entryFile(boundary: string): string | null {
  for (const name of ENTRY_FILES) {
    try {
      if (Deno.statSync(`${boundary}/${name}`).isFile) return `${boundary}/${name}`;
    } catch {
      // not this one
    }
  }
  return null;
}

/** The boundary's exported `Resource` classes, by type, and their compiled entries. */
async function loadProvider(
  declaration: Declaration,
): Promise<{ classes: Map<string, ResourceClass>; entries: Record<string, Record<string, unknown>> }> {
  const { kind, project } = declaration;
  if (project.startsWith("buldoz:")) {
    throw new Refused(
      `${project} is a built-in of the Python provider SDK: it runs on python (19 § bdz.Command)`,
    );
  }
  const entry = entryFile(project);
  if (entry === null) {
    throw new Refused(
      `project provider ${kind}: ${project} has no ${ENTRY_FILES.join(" / ")} (its types are the Resource ` +
        "subclasses that module exports, 19 § Authoring)",
    );
  }
  let module: Record<string, unknown>;
  try {
    module = await import(new URL(`file://${entry}`).href);
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const outside = boundaryMessage(declaration, err);
    if (outside) throw new Refused(outside);
    const refused = refusal(kind, err);
    if (refused) throw new Refused(`importing ${entry}: PermissionError: ${refused}`);
    throw new Refused(`importing ${entry}: ${err.name}: ${err.message}`);
  }
  const found = [...new Set(Object.values(module).filter(isResourceClass))];
  if (!found.length) {
    throw new Refused(
      `project provider ${kind}: ${entry} exports no project.Resource subclass (19 § Authoring)`,
    );
  }
  let entries: Record<string, Record<string, unknown>>;
  try {
    entries = compileEntries(found, kind);
  } catch (error) {
    if (error instanceof ProjectError) throw new Refused(error.message);
    throw error;
  }
  return { classes: new Map(found.map((cls) => [`${kind}:${cls.name}`, cls])), entries };
}

// --------------------------------------------------------------------------- go-plugin services

function pluginMethods(stop: () => void, stopping: () => AbortSignal): Record<string, Method> {
  return {
    "/grpc.health.v1.Health/Check": {
      kind: "unary",
      request: m.HealthCheckRequest,
      response: m.HealthCheckResponse,
      handle: (r) => {
        if (r.service !== "" && r.service !== "plugin") {
          throw new RpcError(Status.NOT_FOUND, "unknown service");
        }
        return { status: m.SERVING };
      },
    },
    "/plugin.GRPCController/Shutdown": {
      kind: "unary",
      request: m.Empty,
      response: m.Empty,
      handle: () => {
        setTimeout(stop, 0); // once this answer is written
        return {};
      },
    },
    // stdio is not mirrored: the stream stays open, empty, until shutdown (as the Python SDK)
    "/plugin.GRPCStdio/StreamStdio": {
      kind: "server_stream",
      request: m.Empty,
      response: m.StdioData,
      handle: async function* (_r, signal) {
        await new Promise<void>((resolve) => {
          if (signal.aborted || stopping().aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield* []; // nothing to send
      },
    },
    // no sub-plugins are brokered: the stream is accepted and drained
    "/plugin.GRPCBroker/StartStream": { kind: "drained" },
  };
}

// --------------------------------------------------------------------------- main

/** Runs the worker until the engine shuts it down; the exit code. */
export async function main(args: string[] = Deno.args): Promise<number> {
  const secrets = new SecretValues();
  const stdout = Deno.stdout;
  const fail = (message: string, code = 2) => {
    writeAll(Deno.stderr, secrets.redact(`${NAME}: ${message}`) + "\n");
    return code;
  };
  if (args.length !== 2) {
    return fail("usage: deno run <flags> @buldoz-dev/buldoz/provider-host <declaration.json> <worker dir>");
  }
  const [declarationPath, worker] = args;
  const host = takeHostVariables();
  if (host[MAGIC_COOKIE_KEY] !== MAGIC_COOKIE_VALUE) {
    writeAll(Deno.stderr, NOT_A_PLUGIN);
    return 1;
  }
  const version = negotiate(host.PLUGIN_PROTOCOL_VERSIONS);
  if (version === null) {
    return fail(
      `plugin speaks protocol versions [${APP_PROTOCOL_VERSIONS}], client offered ${host.PLUGIN_PROTOCOL_VERSIONS}`,
      1,
    );
  }
  const tags = new ActionTags((text) => writeAll(Deno.stderr, text));
  redirectConsole(secrets, tags); // before any provider code runs (19 § Secrets)
  let declaration: Declaration;
  let loaded: Awaited<ReturnType<typeof loadProvider>>;
  try {
    declaration = readDeclaration(declarationPath);
    globalThis.addEventListener("unhandledrejection", (event) => {
      // a promise the provider forgot to await must not stop the worker: logged
      event.preventDefault();
      const reason = event.reason instanceof Error
        ? `${event.reason.name}: ${event.reason.message}`
        : event.reason;
      console.error(`ERROR buldoz.project.${declaration.kind}: unhandled rejection: ${reason}`);
    });
    globalThis.addEventListener("error", (event) => {
      // an exception thrown from a provider's timer callback: logged, the worker goes on
      event.preventDefault();
      console.error(
        `ERROR buldoz.project.${declaration.kind}: uncaught ${event.error?.stack ?? event.message}`,
      );
    });
    loaded = await loadProvider(declaration);
  } catch (error) {
    if (error instanceof Refused) return fail(error.message);
    throw error;
  }

  const provider = new ProjectProvider({
    kind: declaration.kind,
    classes: loaded.classes,
    entries: loaded.entries,
    tmp: `${worker}/tmp`,
    root: declaration.root,
    code: declaration.code,
    secrets,
    log: logFor(declaration.kind),
    tags: declaration.actionTags ? tags : null, // the engine folds each action's lines (19 § The worker)
  });
  const clientCert = host.PLUGIN_CLIENT_CERT;
  const cert = clientCert ? generateCertificate() : null;
  const socket = `${worker}/plugin.sock`;
  let server: Server | null = null;
  let exiting = false;
  const exit = async (code: number) => {
    if (exiting) return;
    exiting = true;
    const watchdog = setTimeout(() => {
      writeAll(Deno.stderr, `plugin still running ${EXIT_TIMEOUT_MS / 1000}s after Shutdown: exiting\n`);
      Deno.exit(1);
    }, EXIT_TIMEOUT_MS);
    Deno.unrefTimer(watchdog);
    await server?.stop();
    try {
      Deno.removeSync(socket);
    } catch {
      // gone already
    }
    Deno.exit(code);
  };
  server = new Server({
    tls: cert && clientCert ? { cert: cert.cert, key: cert.key, clientCa: clientCert } : undefined,
    methods: { ...pluginMethods(() => exit(0), () => server!.stopping), ...provider.methods() },
    onError: (error) => console.error(`ERROR buldoz.project.${declaration.kind}: provider host: ${error}`),
  });
  try {
    Deno.removeSync(socket); // a socket left by a worker that died (a restart reuses its directory)
  } catch {
    // none
  }
  try {
    await server.listen(socket);
  } catch (error) {
    return fail(`cannot listen on ${socket}: ${(error as Error).message}`, 1);
  }
  // the handshake line is the only thing on stdout
  writeAll(
    stdout,
    `${CORE_PROTOCOL_VERSION}|${version}|unix|${socket}|grpc|${cert ? rawBase64(cert.der) : ""}\n`,
  );

  // a worker whose engine died (killed: no Shutdown will come) stops by itself
  const parent = Deno.ppid;
  const watch = setInterval(() => {
    if (Deno.ppid !== parent) {
      writeAll(Deno.stderr, "plugin client is gone: stopping\n");
      exit(0);
    }
  }, 1000);
  Deno.unrefTimer(watch);
  // Ctrl-C in the engine's terminal reaches the whole process group: the engine decides when the worker stops
  Deno.addSignalListener("SIGINT", () => {});
  await new Promise(() => {}); // served until Shutdown (exit) — the server keeps the event loop alive
  return 0;
}

if (import.meta.main) Deno.exit(await main());
