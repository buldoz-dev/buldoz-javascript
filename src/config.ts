/**
 * `Config`, `getStack`, `getProject` (12 § B7), from the engine's `hello`
 * answer (`config` = `[config]` of buldoz.toml, overlaid by the environment
 * and `-c k=v`, 13). Pulumi's TypeScript names: `get`, `require`,
 * `getNumber`, `getBoolean`, `getObject`, `getSecret` and their `require*`.
 *
 * Keys: `new Config()` reads the project namespace (`stage` or
 * `<project>:stage`); `new Config("aws")` reads `aws:<key>`. A value written
 * `{secret = "ssm:/…"}` is a secret ref: only `getSecret`/`requireSecret`
 * return it.
 */
import { BuldozError, type Origin } from "./errors.ts";
import { here } from "./origin.ts";
import { type Output, secretRef } from "./output.ts";
import { hello, type Json } from "./state.ts";

export class ConfigMissingError extends BuldozError {
  constructor(message: string, origin: Origin | null = here()) {
    super(message, origin, "fe.config_missing");
    this.name = "ConfigMissingError";
  }
}

export function getStack(): string {
  return hello().stack;
}

export function getProject(): string {
  return hello().project ?? "";
}

export class Config {
  constructor(readonly name?: string) {}

  private raw(key: string): [boolean, Json] {
    const config = hello().config ?? {};
    const candidates = this.name ? [`${this.name}:${key}`] : [key, `${getProject()}:${key}`];
    for (const candidate of candidates) if (candidate in config) return [true, config[candidate]];
    return [false, undefined];
  }

  private full(key: string): string {
    return this.name ? `${this.name}:${key}` : key;
  }

  private plain(key: string): [boolean, Json] {
    const [found, value] = this.raw(key);
    if (
      found && value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === 1 && "secret" in value
    ) {
      throw new BuldozError(
        `config '${this.full(key)}' is a secret: use requireSecret()/getSecret()`,
        here(),
        "fe.config_type",
      );
    }
    return [found, value];
  }

  private missing(key: string): never {
    throw new ConfigMissingError(
      `missing required configuration '${this.full(key)}' (buldoz.toml [config] or -c ${this.full(key)}=…)`,
    );
  }

  private typed<T>(
    key: string,
    required: boolean,
    convert: (v: Json) => T | undefined,
    kind: string,
  ): T | undefined {
    const [found, value] = this.plain(key);
    if (!found) return required ? this.missing(key) : undefined;
    const converted = convert(value);
    if (converted === undefined) {
      throw new BuldozError(
        `configuration '${this.full(key)}' is not ${kind}: ${JSON.stringify(value)}`,
        here(),
        "fe.config_type",
      );
    }
    return converted;
  }

  get(key: string): Json {
    const [found, value] = this.plain(key);
    return found ? value : undefined;
  }

  require(key: string): Json {
    const [found, value] = this.plain(key);
    return found ? value : this.missing(key);
  }

  getNumber(key: string): number | undefined {
    return this.typed(key, false, toNumber, "a number");
  }

  requireNumber(key: string): number {
    return this.typed(key, true, toNumber, "a number")!;
  }

  getBoolean(key: string): boolean | undefined {
    return this.typed(key, false, toBoolean, "a boolean");
  }

  requireBoolean(key: string): boolean {
    return this.typed(key, true, toBoolean, "a boolean")!;
  }

  getObject<T = Json>(key: string): T | undefined {
    return this.get(key);
  }

  requireObject<T = Json>(key: string): T {
    return this.require(key);
  }

  getSecret(key: string): Output<string> | undefined {
    const [found, value] = this.raw(key);
    if (!found) return undefined;
    if (!(value !== null && typeof value === "object" && typeof value.secret === "string")) {
      throw new BuldozError(
        `config '${this.full(key)}' is not a secret ref: write it { secret = "ssm:/…" } in buldoz.toml`,
        here(),
        "fe.config_type",
      );
    }
    return secretRef(value.secret);
  }

  requireSecret(key: string): Output<string> {
    const value = this.getSecret(key);
    if (value === undefined) {
      throw new ConfigMissingError(`missing required secret configuration '${this.full(key)}'`);
    }
    return value;
  }
}

function toNumber(value: Json): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function toBoolean(value: Json): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && ["true", "false"].includes(value.toLowerCase())) {
    return value.toLowerCase() === "true";
  }
  return undefined;
}
