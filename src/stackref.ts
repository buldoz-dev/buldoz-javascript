/**
 * `StackReference` (12 § B7, 16 § B): values of another stack of the same store.
 *
 * Reads go through the `stack_read` RPC, live (not lock-backed). Every read
 * is recorded in `stack_reads` with `value_hash` = digest of the value (or
 * of the secret handle for sensitive values), exactly as the engine records
 * it. Sensitive values come back as secret handles and stay sensitive.
 */
import { BuldozError } from "./errors.ts";
import { digest } from "./jcs.ts";
import { nodeOrigin } from "./origin.ts";
import { Output } from "./output.ts";
import { snakeOf } from "./registry.ts";
import { arm, call, type Json, program } from "./state.ts";

const STACK = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export interface StackReferenceOutputDetails {
  value?: Json;
  secretValue?: Output<Json>;
}

/** Another stack of the same store, by name; Pulumi's `org/project/stack` names keep the last segment. */
export class StackReference {
  readonly name: string;

  constructor(name: string, args: { name?: string } = {}) {
    const origin = nodeOrigin();
    const stack = (args.name ?? name).split("/").pop()!;
    if (!STACK.test(stack)) {
      throw new BuldozError(`invalid stack name '${stack}' (01 § Address)`, origin, "fe.invalid_name");
    }
    this.name = stack;
    arm();
  }

  private read(params: Record<string, Json>): [boolean, Json] {
    const answer = call("stack_read", params);
    const read: Json = { stack: params.stack };
    if ("export" in params) read.export = params.export;
    else Object.assign(read, { address: params.address, path: params.path ?? [] });
    const plain = !("handle" in answer);
    const value = plain ? answer.value : answer.handle;
    read.value_hash = digest(value);
    program().stackReads.push(read);
    return [plain, value];
  }

  getOutput(name: string): Output<Json> {
    return wrap(...this.read({ stack: this.name, export: name }));
  }

  requireOutput(name: string): Output<Json> {
    return this.getOutput(name);
  }

  getOutputDetails(name: string): StackReferenceOutputDetails {
    const [plain, value] = this.read({ stack: this.name, export: name });
    return plain ? { value } : { secretValue: wrap(false, value) };
  }

  /** Buldoz extension: another stack's resource; attributes are known Outputs. */
  resource(address: string): Record<string, Output<Json>> {
    const [plain, value] = this.read({ stack: this.name, address, path: [] });
    if (!plain) {
      throw new BuldozError(
        `${this.name}/${address} is sensitive as a whole; read its attributes through exports (16)`,
        nodeOrigin(),
        "fe.invalid_value",
      );
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new BuldozError(
        `${this.name}/${address} did not return an attribute map`,
        nodeOrigin(),
        "fe.invalid_value",
      );
    }
    const stack = this.name;
    return new Proxy({}, {
      get(_, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        for (const [key, item] of Object.entries(value as Record<string, Json>)) {
          if (key === prop || snakeOf(key) === prop || snakeOf(key) === snakeOf(prop)) {
            if (item !== null && typeof item === "object" && item.$t === "secret") {
              return new Output(item, { known: false, sensitive: true });
            }
            return new Output(item, { known: true });
          }
        }
        throw new BuldozError(
          `${stack}/${address} has no attribute '${prop}'`,
          nodeOrigin(),
          "fe.unknown_property",
        );
      },
    });
  }
}

function wrap(plain: boolean, value: Json): Output<Json> {
  if (plain) return new Output(value, { known: true });
  const handle = value !== null && typeof value === "object" ? value : { $t: "secret", ref: value };
  return new Output(handle, { known: false, sensitive: true });
}
