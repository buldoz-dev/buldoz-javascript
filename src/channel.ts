/**
 * The program's side of the synth channel (06 § Framing): 4-byte big-endian
 * length + UTF-8 JSON, one request at a time, each answered in order.
 *
 * Deno cannot use the inherited socketpair the Python runtime gets (no API
 * opens a file descriptor number), so the Deno runtime's channel is two
 * paths it opens synchronously (06 § Process model, Deno): `BULDOZ_SYNTH_IN`
 * (engine → program) and `BULDOZ_SYNTH_OUT` (program → engine). The engine
 * passes two inherited pipes as `/dev/fd/<n>`; a test host may pass FIFOs.
 * Synchronous I/O keeps the API synchronous, as in Python: a lookup or a
 * `known` question returns its answer, not a promise.
 */
import { RpcError } from "./errors.ts";

const MAX_FRAME = 256 * 1024 * 1024;

export interface Transport {
  request(method: string, params: Record<string, unknown>): unknown;
}

export class PathChannel implements Transport {
  #in: Deno.FsFile;
  #out: Deno.FsFile;
  #nextId = 1;

  constructor(inPath: string, outPath: string) {
    this.#in = Deno.openSync(inPath, { read: true });
    this.#out = Deno.openSync(outPath, { write: true });
  }

  #readExactly(n: number): Uint8Array {
    const buf = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const read = this.#in.readSync(buf.subarray(got));
      if (read === null || read === 0) {
        throw new RpcError("ChannelClosed", "the engine closed the synth channel");
      }
      got += read;
    }
    return buf;
  }

  #writeAll(data: Uint8Array): void {
    let done = 0;
    while (done < data.length) done += this.#out.writeSync(data.subarray(done));
  }

  request(method: string, params: Record<string, unknown>): unknown {
    const id = this.#nextId++;
    const body = new TextEncoder().encode(JSON.stringify({ id, method, params }));
    const frame = new Uint8Array(4 + body.length);
    new DataView(frame.buffer).setUint32(0, body.length);
    frame.set(body, 4);
    this.#writeAll(frame);
    const length = new DataView(this.#readExactly(4).buffer).getUint32(0);
    if (length > MAX_FRAME) throw new RpcError("ProtocolError", `frame of ${length} bytes`);
    const reply = JSON.parse(new TextDecoder().decode(this.#readExactly(length)));
    if (reply.id !== id) throw new RpcError("ProtocolError", `answer id ${reply.id} for request ${id}`);
    if (reply.error) {
      throw new RpcError(reply.error.code ?? "Error", reply.error.message ?? "", reply.error.data);
    }
    return reply.result;
  }

  close(): void {
    try {
      this.#out.close();
    } catch { /* already closed */ }
    try {
      this.#in.close();
    } catch { /* already closed */ }
  }
}
