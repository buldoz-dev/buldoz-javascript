/**
 * User errors of a Buldoz program (12 § A7). Every error carries the
 * language-neutral code of 12 § A7 (`fe.*`), the one the front-end
 * conformance cases expect, and the origin of the user's line when known.
 */

export interface Origin {
  file: string;
  line: number;
  column?: number;
  stack?: { file: string; line: number; column?: number }[];
  components?: { type: string; name: string }[];
}

export class BuldozError extends Error {
  readonly code: string;
  origin: Origin | null;

  constructor(message: string, origin: Origin | null = null, code = "fe.error") {
    super(origin ? `${message} (${origin.file}:${origin.line})` : message);
    this.name = "BuldozError";
    this.code = code;
    this.origin = origin;
    this.bare = message;
  }

  /** The message without the origin suffix. */
  readonly bare: string;
}

/** A value only known at apply was inspected at synth (12 § B3). */
export class UnknownAtSynth extends BuldozError {
  constructor(message: string, origin: Origin | null = null) {
    super(message, origin, "fe.unknown_at_synth");
    this.name = "UnknownAtSynth";
  }
}

/** An error answer from the engine (06: LockMiss, LookupFailed, InvalidIR…). */
export class RpcError extends Error {
  readonly code: string;
  readonly data: unknown;

  constructor(code: string, message = "", data: unknown = null) {
    super(message ? `${code}: ${message}` : code);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}
