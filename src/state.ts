/**
 * Per-synth program state (12 § A, § B): what the IR builder needs at the
 * end (resources, providers, exports, the lock-backed answers consumed, the
 * stack/known reads), the token table of the run, and the channel to the
 * engine. One synth is one Deno process; `reset()` serves unit tests.
 */
import type { Transport } from "./channel.ts";
import { BuldozError, RpcError } from "./errors.ts";

// deno-lint-ignore no-explicit-any
export type Json = any;

export interface Hello {
  stack: string;
  project?: string;
  config?: Record<string, Json>;
  // a project provider's entry is marked `project: true` (engine spec 19), with its `code` dirs and `builtin` name
  registries?: Record<
    string,
    { root: string; path: string; project?: boolean; code?: string[]; builtin?: string }
  >;
  previous_stacks?: string[];
  mode?: string;
  [key: string]: Json;
}

export interface ProgramState {
  runKey: Uint8Array;
  tokens: unknown[]; // index -> Output
  resources: Map<string, Json>; // address -> Resource internals
  providers: Map<string, Json>; // backend id -> Provider
  exports: Map<string, Json>;
  exportOrigins: Map<string, Json>;
  consumed: Record<string, Json>; // lock_key -> value
  stackReads: Json[];
  knownReads: Json[];
  movedOut: Map<string, string>;
  registriesUsed: Set<string>;
  componentStack: Json[];
  components: Map<string, Json>;
  knownCache: Map<string, [boolean, Json]>;
  reads: Map<string, Json[][]>; // address -> property paths apply()/known read (12 § A9)
  applyCache: Map<string, [unknown, unknown]>;
  armed: boolean;
  root: string; // absolute directory of the entry, the program root
  entry: string; // absolute path of the entry
  hello: Hello | null;
  channel: Transport | null;
  emitted: string | null;
}

function fresh(): ProgramState {
  return {
    runKey: crypto.getRandomValues(new Uint8Array(32)),
    tokens: [],
    resources: new Map(),
    providers: new Map(),
    exports: new Map(),
    exportOrigins: new Map(),
    consumed: {},
    stackReads: [],
    knownReads: [],
    movedOut: new Map(),
    registriesUsed: new Set(),
    componentStack: [],
    components: new Map(),
    knownCache: new Map(),
    reads: new Map(),
    applyCache: new Map(),
    armed: false,
    root: "",
    entry: "",
    hello: null,
    channel: null,
    emitted: null,
  };
}

let current = fresh();

export function program(): ProgramState {
  return current;
}

export function reset(init: Partial<ProgramState> = {}): ProgramState {
  current = { ...fresh(), ...init };
  return current;
}

export function hello(): Hello {
  if (current.hello === null) {
    throw new BuldozError(
      "not running inside buldoz synth (no hello answer from the engine)",
      null,
      "fe.not_in_synth",
    );
  }
  return current.hello;
}

export function call(method: string, params: Record<string, unknown>): Json {
  if (current.channel === null) throw new RpcError("NotInSynth", "no synth channel");
  return current.channel.request(method, params);
}

/** The first declaration arms the end-of-program emit (12 § B8). */
export function arm(): void {
  current.armed = true;
}
