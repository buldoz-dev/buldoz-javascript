/** Small top-level functions of the API (12 § B7, § B8): exports, lookups, moves. */
import { BuldozError } from "./errors.ts";
import { nodeOrigin } from "./origin.ts";
import { type Marks, toIR } from "./output.ts";
import { camelToSnake } from "./registry.ts";
import { defaultProvider, type Provider } from "./resource.ts";
import { arm, call, type Json, program } from "./state.ts";

const EXPORT_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Declare an export (16): stored as a pointer, never a value. Also exported
 * as `export` (`import { export as exportValue }` is not needed: `b.export`
 * works on the namespace import); module-level `export const` is not read.
 */
export function exportValue(name: string, value: unknown): void {
  const origin = nodeOrigin();
  if (typeof name !== "string" || !EXPORT_NAME.test(name)) {
    let hint = "";
    if (typeof name === "string") {
      const snake = camelToSnake(name).replace(/^_+|_+$/g, "");
      if (EXPORT_NAME.test(snake)) hint = `; did you mean '${snake}'?`;
    }
    throw new BuldozError(
      `export name ${JSON.stringify(name)} must match [a-z][a-z0-9_]{0,63} (01)${hint}`,
      origin,
      "fe.invalid_export",
    );
  }
  const state = program();
  if (state.exports.has(name)) {
    const first = state.exportOrigins.get(name);
    throw new BuldozError(
      `export '${name}' is declared twice (first at ${first.file}:${first.line})`,
      origin,
      "fe.invalid_export",
    );
  }
  const marks: Marks = [];
  const ir = toIR(value, ["outputs", name], marks);
  if (marks.some(([, literal]) => literal)) {
    // 15/16: an export is stored as a definition; a sensitive literal would be stored (and shown) in clear.
    throw new BuldozError(
      `export '${name}' holds a sensitive literal: export a secretRef(...) or the resource attribute instead`,
      origin,
      "fe.sensitive_literal",
    );
  }
  state.exports.set(name, ir);
  state.exportOrigins.set(name, origin);
  arm();
}

/**
 * Low-level lock-backed lookup (06 `lookup`): the engine answers from the
 * lock file (or resolves and pins, outside strict mode). The consumed entry
 * counts in the IR's `lock_hash`.
 */
export function lookup(
  kind: string,
  args: Record<string, unknown> = {},
  opts: { provider?: Provider } = {},
): Json {
  const origin = nodeOrigin();
  const ns = kind.slice(kind.indexOf(":") + 1).split(".", 1)[0];
  const provider = opts.provider ?? defaultProvider(ns, origin);
  const answer = call("lookup", { kind, backend: provider.ir(), args: args ?? {}, origin });
  program().consumed[answer.lock_key] = answer.value;
  return answer.value;
}

/** Low-level lock-backed inventory read (06 `inventory`): `[{pid, properties, tags}]`. */
export function inventory(
  typeName: string,
  filter: Record<string, unknown> = {},
  opts: { provider?: Provider } = {},
): Json[] {
  const origin = nodeOrigin();
  const ns = typeName.split(":", 1)[0];
  const provider = opts.provider ?? defaultProvider(ns, origin);
  const answer = call("inventory", {
    type: typeName,
    backend: { ...provider.ir(), id: provider.backendId },
    filter: filter ?? {},
    origin,
  });
  program().consumed[answer.lock_key] = answer.value;
  return [...(answer.value.items ?? [])];
}

/** The resource at `address` is moving to stack `toStack` (14 § Source side). */
export function movedOut(address: string, toStack: string): void {
  const origin = nodeOrigin();
  if (typeof address !== "string" || !address || typeof toStack !== "string" || !toStack) {
    throw new BuldozError(
      "movedOut(address, toStack) takes two non-empty strings",
      origin,
      "fe.invalid_move",
    );
  }
  const state = program();
  if (state.resources.has(address)) {
    throw new BuldozError(
      `movedOut('${address}'): the program still declares ${address}; remove it`,
      origin,
      "fe.invalid_move",
    );
  }
  if ((state.movedOut.get(address) ?? toStack) !== toStack) {
    throw new BuldozError(`movedOut('${address}') names two stacks`, origin, "fe.invalid_move");
  }
  state.movedOut.set(address, toStack);
  arm();
}
