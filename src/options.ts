/**
 * Resource options (12 § A6, § B4), Pulumi's TypeScript spelling:
 *
 * | option                    | IR                                          |
 * | ------------------------- | ------------------------------------------- |
 * | protect                   | lifecycle.protect                           |
 * | retainOnDelete            | lifecycle.retain_on_delete                  |
 * | ignoreChanges             | lifecycle.ignore_changes (program paths)    |
 * | replaceOnChanges          | lifecycle.replace_on_paths                  |
 * | replacementTrigger        | lifecycle.replace_on                        |
 * | deleteBeforeReplace       | lifecycle.create_before_destroy = false     |
 * | dependsOn                 | lifecycle.depends_on                        |
 * | customTimeouts            | lifecycle.timeouts (Go durations → ISO)     |
 * | aliases                   | aliases                                     |
 * | import                    | adopt                                       |
 * | parent                    | address prefix (components)                 |
 * | provider / providers      | backend                                     |
 * | additionalSecretOutputs   | sensitive_paths                             |
 * | key (Buldoz)              | address key (`name:key`, 01)                |
 * | sinks (Buldoz)            | sinks                                       |
 */
import { BuldozError } from "./errors.ts";
import { here } from "./origin.ts";
import { refuseHandle } from "./compound.ts";
import { didYouMean } from "./registry.ts";
import type { Json } from "./state.ts";

export interface CustomTimeouts {
  create?: string;
  update?: string;
  delete?: string;
}

/** A previous identity of a resource (01 § Aliases). */
export interface Alias {
  name?: string;
  parent?: unknown;
  stack?: string;
  key?: string;
}

/** Another stack of the store, with an address prefix in it: the source of `group(…, {movedFrom})` (14). */
export class Stack {
  constructor(readonly name: string, readonly prefix = "") {}
}

/** `{import: adopt(identifier, {ifMissing, takeover})}` (01 § Adopt); a plain `import: id` is `adopt(id)`. */
export class Adopt {
  constructor(
    readonly identifier: unknown,
    readonly ifMissing: "fail" | "create" = "fail",
    readonly takeover = false,
  ) {}
}

export function adopt(
  identifier: unknown,
  opts: { ifMissing?: "fail" | "create"; takeover?: boolean } = {},
): Adopt {
  return new Adopt(identifier, opts.ifMissing ?? "fail", opts.takeover ?? false);
}

export interface ResourceOptions {
  parent?: unknown;
  provider?: unknown;
  providers?: unknown[] | Record<string, unknown>;
  dependsOn?: unknown[] | unknown;
  protect?: boolean;
  retainOnDelete?: boolean;
  ignoreChanges?: string[];
  replaceOnChanges?: string[];
  replacementTrigger?: unknown;
  deleteBeforeReplace?: boolean;
  customTimeouts?: CustomTimeouts;
  aliases?: (Alias | string)[];
  import?: unknown;
  additionalSecretOutputs?: string[];
  /** Buldoz: the address key (`name:key`, 01). */
  key?: string;
  /** Buldoz: attribute → sink URI (01 § Sinks). */
  sinks?: Record<string, string>;
}

/** The options after checking, with every list present. */
export interface Options {
  parent: Json;
  provider: Json;
  providers: Json;
  dependsOn: Json[];
  protect: boolean | undefined;
  retainOnDelete: boolean | undefined;
  ignoreChanges: string[];
  replaceOnChanges: string[];
  replacementTrigger: Json;
  deleteBeforeReplace: boolean | undefined;
  customTimeouts: CustomTimeouts | undefined;
  aliases: (Alias | string)[];
  import: Json;
  additionalSecretOutputs: string[];
  key: string | undefined;
  sinks: Record<string, string> | undefined;
}

const SUPPORTED = new Set([
  "parent",
  "provider",
  "providers",
  "dependsOn",
  "protect",
  "retainOnDelete",
  "ignoreChanges",
  "replaceOnChanges",
  "replacementTrigger",
  "deleteBeforeReplace",
  "customTimeouts",
  "aliases",
  "import",
  "additionalSecretOutputs",
  "key",
  "sinks",
]);

// Pulumi options Buldoz does not have, with the hint of 12 § B9.
const UNSUPPORTED: Record<string, string> = {
  transformations: "Buldoz has no resource transformations: build the properties before the call",
  transforms: "Buldoz has no resource transforms: build the properties before the call",
  hooks: "Buldoz has no resource hooks",
  deletedWith: "deletedWith is not supported (12 § B9): the planner orders deletes from dependencies",
  version: "provider versions are pinned in buldoz.toml [providers] / [registries], not per resource",
  pluginDownloadURL: "provider sources are set in buldoz.toml [providers]",
  urn: "Buldoz has no URNs: resources are identified by their address (12 § A2)",
  id: "to take over an existing resource use import (adopt)",
  hideDiffs: "hideDiffs is not supported",
  retainOnDeleteWith: "not supported",
};

const isPlainObjectLike = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const list = (value: unknown): Json[] =>
  value === undefined || value === null ? [] : Array.isArray(value) ? [...value] : [value];

export function checkOptions(opts: unknown): Options {
  if (opts !== undefined && opts !== null && (typeof opts !== "object" || Array.isArray(opts))) {
    throw new BuldozError("opts must be an object of resource options", here(), "fe.invalid_option");
  }
  const given = (opts ?? {}) as Record<string, Json>;
  for (const name of Object.keys(given)) {
    if (name in UNSUPPORTED) {
      throw new BuldozError(`opts.${name}: ${UNSUPPORTED[name]}`, here(), "fe.unsupported");
    }
    if (!SUPPORTED.has(name)) {
      throw new BuldozError(
        `no resource option '${name}'${didYouMean(name, SUPPORTED)}`,
        here(),
        "fe.invalid_option",
      );
    }
  }
  for (const option of ["parent", "provider", "providers", "dependsOn"]) { // 12 § A9: handles are not resources
    const value = given[option];
    const values = Array.isArray(value)
      ? value
      : isPlainObjectLike(value) && option === "providers"
      ? Object.values(value)
      : [value];
    for (const v of values) refuseHandle(v, `opts.${option}`, here);
  }
  return {
    parent: given.parent ?? null,
    provider: given.provider ?? null,
    providers: given.providers ?? null,
    dependsOn: list(given.dependsOn),
    protect: given.protect ?? undefined,
    retainOnDelete: given.retainOnDelete ?? undefined,
    ignoreChanges: list(given.ignoreChanges),
    replaceOnChanges: list(given.replaceOnChanges),
    replacementTrigger: given.replacementTrigger ?? null,
    deleteBeforeReplace: given.deleteBeforeReplace ?? undefined,
    customTimeouts: given.customTimeouts ?? undefined,
    aliases: list(given.aliases),
    import: given.import ?? null,
    additionalSecretOutputs: list(given.additionalSecretOutputs),
    key: given.key ?? undefined,
    sinks: given.sinks ?? undefined,
  };
}

const GO_UNIT: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001, us: 1e-6, "µs": 1e-6, ns: 1e-9 };
const GO_PART = /(\d+(?:\.\d+)?)(h|ms|us|µs|ns|m|s)/y;

/** `"1h30m"` → `"PT1H30M"` (Pulumi's customTimeouts use Go durations; the IR uses ISO 8601). */
export function goDurationToIso(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new BuldozError(`invalid duration ${JSON.stringify(value)}`, here(), "fe.invalid_option");
  }
  if (value.startsWith("P")) return value;
  let position = 0;
  let seconds = 0;
  GO_PART.lastIndex = 0;
  for (let match = GO_PART.exec(value); match; match = GO_PART.exec(value)) {
    seconds += Number(match[1]) * GO_UNIT[match[2]];
    position = GO_PART.lastIndex;
  }
  if (position !== value.length) {
    throw new BuldozError(
      `invalid duration '${value}' (Go style like '30m', '1h30m', or ISO 8601)`,
      here(),
      "fe.invalid_option",
    );
  }
  const whole = Math.round(seconds);
  if (whole <= 0) {
    throw new BuldozError(`duration '${value}' rounds to 0 seconds`, here(), "fe.invalid_option");
  }
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  return "PT" + (hours ? `${hours}H` : "") + (minutes ? `${minutes}M` : "") + (secs ? `${secs}S` : "");
}

export function timeoutsToIR(timeouts: CustomTimeouts): Record<string, string> {
  const out: Record<string, string> = {};
  for (const op of ["create", "update", "delete"] as const) {
    if (timeouts[op] !== undefined && timeouts[op] !== null) out[op] = goDurationToIso(timeouts[op]);
  }
  return out;
}
