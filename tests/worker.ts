/**
 * A test stand-in for the engine's side of a Deno project worker (engine
 * spec 19 § The worker): starts `src/provider_host.ts` with the engine's
 * command line (`project_providers.deno_command` and `deno_flags`: deny-all
 * plus `allow`, the per-launch worker directory, the go-plugin variables),
 * reads the handshake line and talks gRPC to it over the Unix socket with
 * AutoMTLS — the engine's client certificate in `PLUGIN_CLIENT_CERT`, the
 * worker's announced on stdout.
 */
import http2 from "node:http2";
import tls from "node:tls";
import { decode, encode, type Message, type Schema } from "../src/host/protobuf.ts";
import { type Certificate, generateCertificate } from "../src/host/x509.ts";
import { REPO } from "./host.ts";

export const PROVIDERS = `${REPO}/tests/providers`;
const COOKIE = "d602bf8f470bc67ca7faa0386276bbdd4330efaf76d1a219cb4d6991ca9872b2";
const HOST_VARIABLES = ["TF_PLUGIN_MAGIC_COOKIE", "PLUGIN_PROTOCOL_VERSIONS", "PLUGIN_CLIENT_CERT"];

export interface Allow {
  run?: boolean;
  net?: string[] | true;
  read?: string[];
  write?: string[];
  env?: string[];
}

export interface Options {
  kind?: string;
  allow?: Allow;
  /** Variables the engine passes (`pass_env` matches, `env` values): readable without `allow.env`. */
  passed?: Record<string, string>;
  /** false: no magic cookie in the worker's environment. */
  cookie?: boolean;
  /** false: the client presents no certificate (AutoMTLS requires one). */
  present?: boolean;
  /** The declaration's `action_tags` (19 § The worker: the engine asks for them). */
  actionTags?: boolean;
}

export interface Reply {
  status: number;
  message: string;
  responses: Message[];
}

export class Worker {
  #session: http2.ClientHttp2Session | null = null;
  #stderr: Promise<string>;
  #stdout: ReadableStreamDefaultReader<Uint8Array>;

  constructor(
    readonly process: Deno.ChildProcess,
    readonly dir: string,
    readonly client: Certificate,
    readonly present: boolean,
  ) {
    this.#stderr = new Response(process.stderr).text();
    this.#stdout = process.stdout.getReader();
  }

  get tmp(): string {
    return `${this.dir}/tmp`;
  }

  /** The handshake line; null when the worker exited without one. */
  async handshake(): Promise<string[] | null> {
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await this.#stdout.read();
      if (done) return null;
      text += new TextDecoder().decode(value);
    }
    const parts = text.split("\n")[0].split("|");
    const pem = parts[5]
      ? `-----BEGIN CERTIFICATE-----\n${parts[5].padEnd(Math.ceil(parts[5].length / 4) * 4, "=")}\n` +
        "-----END CERTIFICATE-----\n"
      : null;
    this.#session = http2.connect("https://localhost", {
      createConnection: () =>
        tls.connect({
          path: parts[3],
          ca: pem ?? undefined,
          ...(this.present ? { cert: this.client.cert, key: this.client.key } : {}),
          servername: "localhost",
          ALPNProtocols: ["h2"],
        }),
    });
    this.#session.on("error", () => {});
    return parts;
  }

  /** One gRPC call: every response message, the status and its message. */
  call(path: string, request: Schema, response: Schema, message: Message): Promise<Reply> {
    const session = this.#session;
    if (session === null) throw new Error("no handshake yet");
    return new Promise((resolve, reject) => {
      const stream = session.request({
        ":method": "POST",
        ":path": path,
        "content-type": "application/grpc",
        te: "trailers",
      });
      const chunks: Uint8Array[] = [];
      let status = -1;
      let text = "";
      const take = (headers: http2.IncomingHttpHeaders) => {
        if (headers["grpc-status"] !== undefined) {
          status = Number(headers["grpc-status"]);
          text = decodeURIComponent(String(headers["grpc-message"] ?? ""));
        }
      };
      stream.on("response", take);
      stream.on("trailers", take);
      stream.on("data", (chunk: Uint8Array) => chunks.push(new Uint8Array(chunk)));
      stream.on("error", reject);
      stream.on("end", () => {
        const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const chunk of chunks) {
          body.set(chunk, at);
          at += chunk.length;
        }
        const responses: Message[] = [];
        for (let i = 0; i + 5 <= body.length;) {
          const length = new DataView(body.buffer, i + 1, 4).getUint32(0);
          responses.push(decode(response, body.subarray(i + 5, i + 5 + length)));
          i += 5 + length;
        }
        resolve({ status, message: text, responses });
      });
      const data = encode(request, message);
      const frame = new Uint8Array(5 + data.length);
      new DataView(frame.buffer).setUint32(1, data.length);
      frame.set(data, 5);
      stream.end(frame);
    });
  }

  /** go-plugin's end of a session: Shutdown, then the exit code and stderr. */
  async shutdown(): Promise<{ code: number; stderr: string }> {
    if (this.#session !== null) {
      try {
        await this.call("/plugin.GRPCController/Shutdown", {}, {}, {});
      } catch {
        // the worker may close the connection while answering
      }
      this.#session.close();
    }
    return await this.wait();
  }

  /** The exit code and stderr (the worker exits by itself, or is killed after 10 s). */
  async wait(): Promise<{ code: number; stderr: string }> {
    const timer = setTimeout(() => this.process.kill(), 10_000);
    const status = await this.process.status;
    clearTimeout(timer);
    this.#session?.destroy();
    this.#stdout.releaseLock();
    await this.process.stdout.cancel().catch(() => {});
    const stderr = await this.#stderr;
    await Deno.remove(this.dir, { recursive: true });
    return { code: status.code, stderr };
  }
}

/** Starts the host on `boundary` with the engine's command line (module doc). */
export async function startWorker(boundary: string, options: Options = {}): Promise<Worker> {
  const kind = options.kind ?? "probe";
  const allow = options.allow ?? {};
  const dir = await Deno.makeTempDir({ prefix: "bdz-worker-test-" });
  await Deno.mkdir(`${dir}/tmp`);
  const declaration = `${dir}/declaration.json`;
  await Deno.writeTextFile(
    declaration,
    JSON.stringify({
      kind,
      project: boundary,
      code: [],
      root: PROVIDERS,
      allow,
      runtime: "deno",
      ...(options.actionTags ? { action_tags: true } : {}),
    }),
  );
  const socket = `${dir}/plugin.sock`;
  const tmp = `${dir}/tmp`;
  const passed = options.passed ?? {};
  const hosts = Array.isArray(allow.net) ? allow.net : [];
  const args = [
    "run",
    "--quiet",
    "--no-prompt",
    "--cached-only",
    "--no-lock",
    `--config=${REPO}/deno.json`,
    "--deny-ffi",
    "--deny-sys",
    allow.net === true ? "--allow-net" : `--allow-net=${[`unix:${socket}`, ...hosts].join(",")}`,
    allow.run ? "--allow-run" : "--deny-run",
    `--allow-read=${[socket, tmp, declaration, boundary, ...(allow.read ?? [])].join(",")}`,
    `--allow-write=${[socket, tmp, ...(allow.write ?? [])].join(",")}`,
    `--allow-env=${
      [...HOST_VARIABLES, "TMPDIR", ...Object.keys(passed).sort(), ...(allow.env ?? [])].join(",")
    }`,
    `${REPO}/src/provider_host.ts`,
    declaration,
    dir,
  ];
  const client = generateCertificate();
  const env: Record<string, string> = {
    PATH: Deno.env.get("PATH") ?? "",
    HOME: Deno.env.get("HOME") ?? "",
    NO_COLOR: "1",
    DENO_NO_UPDATE_CHECK: "1",
    TMPDIR: tmp,
    PLUGIN_PROTOCOL_VERSIONS: "5,6",
    PLUGIN_UNIX_SOCKET_DIR: dir,
    ...passed,
  };
  if (options.cookie ?? true) env.TF_PLUGIN_MAGIC_COOKIE = COOKIE;
  env.PLUGIN_CLIENT_CERT = client.cert;
  const process = new Deno.Command(Deno.execPath(), {
    args,
    cwd: PROVIDERS,
    clearEnv: true,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  return new Worker(process, dir, client, options.present ?? true);
}
