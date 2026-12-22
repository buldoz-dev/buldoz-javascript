/**
 * A minimal gRPC server over `node:http2` (Deno's Node compatibility layer):
 * unary and server-streaming methods, client streams drained, identity
 * encoding only, status in trailers. Enough for the go-plugin services and the
 * provider protocol a project provider serves (the engine's client is
 * grpcio); no dependency beyond Deno.
 *
 * Listening on a Unix socket needs Deno's `net` permission for
 * `unix:<path>` and `read`/`write` for the path itself: the engine grants
 * exactly those for the worker's socket (engine spec 19 § The worker).
 */
import http2 from "node:http2";
import { decode, encode, type Message, type Schema } from "./protobuf.ts";

/** gRPC status codes used here. */
export const Status = {
  OK: 0,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  NOT_FOUND: 5,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
} as const;

/** 256 MiB, as the engine's client and the Python SDK's server. */
export const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

/** An RPC failure with its gRPC status (`context.abort` in grpcio). */
export class RpcError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "RpcError";
  }
}

export interface Unary {
  kind: "unary";
  request: Schema;
  response: Schema;
  handle(request: Message): Message | Promise<Message>;
}

export interface ServerStream {
  kind: "server_stream";
  request: Schema;
  response: Schema;
  handle(request: Message, signal: AbortSignal): AsyncIterable<Message> | Iterable<Message>;
}

/** A client (or bidirectional) stream whose messages are drained; it answers nothing until `signal`. */
export interface Drained {
  kind: "drained";
}

export type Method = Unary | ServerStream | Drained;

export interface ServerOptions {
  /** PEM of the server certificate and key; absent: plaintext HTTP/2 (go-plugin without AutoMTLS). */
  tls?: { cert: string; key: string; clientCa: string };
  /** `/package.Service/Method` → its implementation. */
  methods: Record<string, Method>;
  /** Called with a failure the server cannot answer (written to stderr by default). */
  onError?: (error: unknown) => void;
}

/** Percent-encoding of `grpc-message` (gRPC over HTTP/2: printable ASCII except `%`). */
function grpcMessage(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    out += byte >= 0x20 && byte <= 0x7e && byte !== 0x25
      ? String.fromCharCode(byte)
      : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

function frame(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + data.length);
  new DataView(out.buffer).setUint32(1, data.length);
  out.set(data, 5);
  return out;
}

/** Splits a gRPC request body into its messages. */
class Deframer {
  #buffer = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.#buffer.length + chunk.length);
    merged.set(this.#buffer);
    merged.set(chunk, this.#buffer.length);
    this.#buffer = merged;
    const out: Uint8Array[] = [];
    while (this.#buffer.length >= 5) {
      const view = new DataView(this.#buffer.buffer, this.#buffer.byteOffset, 5);
      if (view.getUint8(0) !== 0) {
        throw new RpcError(Status.UNIMPLEMENTED, "compressed messages are not supported");
      }
      const length = view.getUint32(1);
      if (length > MAX_MESSAGE_BYTES) {
        throw new RpcError(Status.INVALID_ARGUMENT, `a message of ${length} bytes exceeds the limit`);
      }
      if (this.#buffer.length < 5 + length) break;
      out.push(this.#buffer.slice(5, 5 + length));
      this.#buffer = this.#buffer.slice(5 + length);
    }
    return out;
  }
}

type Stream = http2.ServerHttp2Stream;

function headers(): http2.OutgoingHttpHeaders {
  return { ":status": 200, "content-type": "application/grpc" };
}

function fail(stream: Stream, error: unknown, started: boolean): void {
  const status = error instanceof RpcError ? error.status : Status.UNKNOWN;
  const message = error instanceof Error ? error.message : String(error);
  const trailers = { "grpc-status": String(status), "grpc-message": grpcMessage(message) };
  if (stream.destroyed || stream.closed) return;
  if (!started && !stream.headersSent) {
    stream.respond({ ...headers(), ...trailers }, { endStream: true }); // trailers-only
    return;
  }
  finish(stream, trailers);
}

function finish(stream: Stream, trailers: Record<string, string>): void {
  if (stream.destroyed || stream.closed) return;
  stream.once("wantTrailers", () => stream.sendTrailers(trailers));
  stream.end();
}

function write(stream: Stream, data: Uint8Array): Promise<void> {
  return new Promise((resolve) => {
    if (stream.write(data)) resolve();
    else stream.once("drain", () => resolve());
  });
}

/** A gRPC server listening on a Unix socket (see the module doc). */
export class Server {
  #server: http2.Http2Server | http2.Http2SecureServer;
  #inflight = 0;
  #stopping = new AbortController();
  #idle: (() => void)[] = [];

  constructor(readonly options: ServerOptions) {
    const onStream = (stream: Stream, head: http2.IncomingHttpHeaders) => this.#dispatch(stream, head);
    const settings = { maxHeaderListSize: 64 * 1024 };
    this.#server = options.tls
      ? http2.createSecureServer({
        key: options.tls.key,
        cert: options.tls.cert,
        ca: options.tls.clientCa,
        requestCert: true,
        rejectUnauthorized: true,
        allowHTTP1: false,
        settings,
      })
      : http2.createServer({ settings });
    this.#server.on("stream", onStream);
    this.#server.on("error", (error: unknown) => (options.onError ?? console.error)(error));
  }

  /** Listens on the Unix socket `path`. */
  listen(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(path, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
  }

  /** Aborted when the server stops: long-lived streams end. */
  get stopping(): AbortSignal {
    return this.#stopping.signal;
  }

  /** Stops accepting calls, ends the long-lived streams, and resolves once in-flight calls are answered. */
  stop(grace = 1000): Promise<void> {
    this.#stopping.abort();
    this.#server.close();
    if (this.#inflight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, grace);
      this.#idle.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  #enter(): void {
    this.#inflight++;
  }

  #leave(): void {
    if (--this.#inflight === 0) { for (const wake of this.#idle.splice(0)) wake(); }
  }

  #dispatch(stream: Stream, head: http2.IncomingHttpHeaders): void {
    stream.on("error", () => {}); // a client that went away: nothing to answer
    const path = String(head[":path"] ?? "");
    const method = this.options.methods[path];
    if (method === undefined) {
      stream.resume();
      fail(stream, new RpcError(Status.UNIMPLEMENTED, `unknown method ${path}`), false);
      return;
    }
    if (method.kind === "drained") {
      stream.respond(headers(), { waitForTrailers: true });
      stream.resume();
      const end = () => finish(stream, { "grpc-status": "0" });
      stream.on("end", end);
      this.stopping.addEventListener("abort", end, { once: true });
      return;
    }
    const deframer = new Deframer();
    const messages: Uint8Array[] = [];
    stream.on("data", (chunk: Uint8Array) => {
      try {
        messages.push(...deframer.push(new Uint8Array(chunk)));
      } catch (error) {
        fail(stream, error, false);
        stream.destroy();
      }
    });
    stream.on("end", () => {
      if (stream.destroyed) return;
      if (messages.length !== 1) {
        fail(
          stream,
          new RpcError(Status.INVALID_ARGUMENT, `expected one request message, got ${messages.length}`),
          false,
        );
        return;
      }
      this.#enter();
      this.#run(stream, method, messages[0]).finally(() => this.#leave());
    });
  }

  async #run(stream: Stream, method: Unary | ServerStream, body: Uint8Array): Promise<void> {
    let started = false;
    try {
      const request = decode(method.request, body);
      if (method.kind === "unary") {
        const response = encode(method.response, await method.handle(request));
        if (stream.destroyed) return;
        stream.respond(headers(), { waitForTrailers: true });
        started = true;
        await write(stream, frame(response));
      } else {
        const closed = new AbortController();
        stream.once("close", () => closed.abort());
        const signal = AbortSignal.any([closed.signal, this.stopping]);
        stream.respond(headers(), { waitForTrailers: true });
        started = true;
        for await (const message of method.handle(request, signal)) {
          if (stream.destroyed) return;
          await write(stream, frame(encode(method.response, message)));
        }
      }
      finish(stream, { "grpc-status": "0" });
    } catch (error) {
      if (!(error instanceof RpcError)) (this.options.onError ?? console.error)(error);
      fail(stream, error instanceof RpcError ? error : new RpcError(Status.UNKNOWN, `${error}`), started);
    }
  }
}
