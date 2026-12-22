/**
 * Project providers under Deno: the authoring surface (engine spec
 * `19-project-providers.md` § Authoring; the TypeScript counterpart of
 * buldoz-python's `buldoz_provider.project`).
 *
 * A project provider is a provider written in the project's own code: its
 * boundary directory (`[providers] hooks = { project = "providers/hooks",
 * runtime = "deno" }`) holds a `mod.ts` whose exported `Resource` subclasses
 * are its types (`hooks:Webhook`). The engine runs it in a sandboxed Deno
 * worker (`@buldoz-dev/buldoz/provider-host`), with Deno's permission flags
 * from the entry's `allow` table.
 *
 * ```ts
 * // providers/hooks/mod.ts
 * import * as project from "@buldoz-dev/buldoz/provider";
 *
 * export class Webhook extends project.Resource {
 *   static override fields = {
 *     url: project.input("string"),
 *     token: project.input("string", { sensitive: true, required: false }),
 *     hook_id: project.output("string", { identifier: true }),
 *   };
 *
 *   async create(desired: project.Values, ctx: project.Context) {
 *     const response = await fetch("https://hooks.internal/hooks", { method: "POST", body: JSON.stringify(desired) });
 *     return { hook_id: (await response.json()).id };
 *   }
 *   async read(identifier: project.Values, ctx: project.Context) { … }     // omit it: not observable
 *   async update(identifier, desired, prior, ctx) { … }                    // omit it: changes replace
 *   async delete(identifier, prior, ctx) { … }                             // MUST be idempotent
 * }
 * ```
 *
 * `compileEntry` turns such a class into a registry entry — the same entry
 * buldoz-python compiles from the same declaration (the engine's conformance
 * suite checks both): inputs and outputs → `schema`, `read_only`, `names`;
 * `identifier: true` outputs → `identity.primary` (provider-assigned,
 * global); no `read` → `observe.selectors: []` (not observable); no `update`
 * → every input `create_only`; `sensitive` / `default` → per-property
 * metadata; `schemaVersion`, `ownership = "tags"` (one `tags: true` object
 * input, `read` and `list`), `timeouts`, `createBeforeDestroy` as in Python.
 *
 * Operations (all may be `async`): `create(desired, ctx)` returns the output
 * values (identifier outputs included); `read(identifier, ctx)` the object's
 * values or `null` when absent; `update(identifier, desired, prior, ctx)` the
 * outputs that changed (`null`: none); `delete(identifier, prior, ctx)`
 * nothing; `list(ctx)` every object (`tags` ownership); `upgrade(state,
 * fromVersion)` the state at the current `schemaVersion`. Failures are
 * thrown as the error classes below (the 05 taxonomy); anything else is
 * `Fatal` with its stack.
 */

/** JSON values as the operations see them. */
// deno-lint-ignore no-explicit-any
export type Values = Record<string, any>;

/** A property's JSON type; `"any"`: any JSON value. */
export type FieldType = "string" | "integer" | "number" | "boolean" | "object" | "array" | "any";

/** The 19 § Authoring operations: `create` is required, the rest optional. */
export const OPERATIONS = ["create", "read", "update", "delete", "check", "upgrade", "list"] as const;
export type Operation = typeof OPERATIONS[number];

/** A declaration error of a project provider (named class and field). */
export class ProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectError";
  }
}

// --------------------------------------------------------------------------- errors (05 taxonomy)

/**
 * An operation failed with a class of the 05 error taxonomy: throw one of the
 * subclasses (`new project.NotFound("no such hook")`). `code` is the
 * provider's own error code (default: the class name), `retryAfter` seconds
 * when the remote said when to retry.
 */
export class ProviderError extends Error {
  static readonly errorClass: string = "Fatal";
  readonly code: string;
  readonly retryAfter: number | null;

  constructor(message = "", options: { code?: string; retryAfter?: number | null } = {}) {
    super(message);
    this.name = new.target.name;
    this.code = options.code || new.target.name;
    this.retryAfter = options.retryAfter ?? null;
  }

  /** The taxonomy class (`Transient`, `NotFound`, …). */
  get errorClass(): string {
    return (this.constructor as typeof ProviderError).errorClass;
  }
}

export class Transient extends ProviderError {
  static override readonly errorClass = "Transient";
}
export class Throttled extends ProviderError {
  static override readonly errorClass = "Throttled";
}
export class AlreadyExists extends ProviderError {
  static override readonly errorClass = "AlreadyExists";
}
export class PreconditionFailed extends ProviderError {
  static override readonly errorClass = "PreconditionFailed";
}
export class DependencyViolation extends ProviderError {
  static override readonly errorClass = "DependencyViolation";
}
export class OperationInProgress extends ProviderError {
  static override readonly errorClass = "OperationInProgress";
}
export class NotFound extends ProviderError {
  static override readonly errorClass = "NotFound";
}
export class Invalid extends ProviderError {
  static override readonly errorClass = "Invalid";
}
export class Forbidden extends ProviderError {
  static override readonly errorClass = "Forbidden";
}
export class QuotaExceeded extends ProviderError {
  static override readonly errorClass = "QuotaExceeded";
}
export class Fatal extends ProviderError {
  static override readonly errorClass = "Fatal";
}

// --------------------------------------------------------------------------- context and secrets

/** The worker's log: lines on its stderr, captured (and redacted) by the engine (`bdz -v`). */
export interface Log {
  debug(message: string): void;
  info(message: string): void;
  warning(message: string): void;
  error(message: string): void;
}

/**
 * What an operation is given besides its values (19 § Authoring): the backend
 * `config`, the `phase` (`observe` for reads, `apply` for mutations), a `log`,
 * the worker's own `tmp` directory (the only place it may write by default),
 * the `kind` and the `type`, the project `root` and the declared `code`
 * directories (absolute paths), and the `deadline` of a mutation (`null` for
 * reads, or when the engine sent none) — never engine internals.
 */
export interface Context {
  readonly kind: string;
  readonly type: string;
  readonly phase: string;
  readonly config: Values;
  readonly log: Log;
  readonly tmp: string;
  readonly root: string;
  readonly code: readonly string[];
  readonly deadline: Date | null;
}

/**
 * An output value sensitive for this object only: `create` / `update` may
 * return `{ token: new project.Secret(value) }` — the engine keeps it as a
 * sensitive (generated) value and the worker's output redacts it, as for an
 * output declared `sensitive: true`.
 */
const SECRET_BRAND: unique symbol = Symbol.for("buldoz.project.Secret") as never;

export class Secret {
  readonly [SECRET_BRAND] = true;

  constructor(readonly value: unknown) {}

  toString(): string {
    return "project.Secret(<redacted>)";
  }

  toJSON(): string {
    return "<redacted>";
  }
}

/** Is `value` a `project.Secret` (of any copy of this module)? */
export function isSecret(value: unknown): value is Secret {
  return typeof value === "object" && value !== null &&
    (value as Record<symbol, unknown>)[SECRET_BRAND] === true;
}

// --------------------------------------------------------------------------- declaration

const MISSING = Symbol("missing");

/** Options of a declared input (19 § Authoring). */
export interface InputOptions {
  /** Default true: the program must set it (unless it has a `default`). */
  required?: boolean;
  sensitive?: boolean;
  /** The entry's per-property default (absent ≡ default in comparisons, 11). */
  default?: unknown;
  /** A change replaces the object (every input is, without `update`). */
  createOnly?: boolean;
  doc?: string;
  /** The tag map of a `tags`-ownership type: the engine writes its markers in it. */
  tags?: boolean;
}

/** Options of a declared output. */
export interface OutputOptions {
  /** Part of the primary identifier (at least one output per type). */
  identifier?: boolean;
  sensitive?: boolean;
  doc?: string;
}

/** A declared field: what `input()` / `output()` return. */
export interface Field {
  readonly kind: "input" | "output";
  readonly type: FieldType;
  readonly required: boolean;
  readonly sensitive: boolean;
  readonly default: unknown;
  readonly createOnly: boolean;
  readonly identifier: boolean;
  readonly tags: boolean;
  readonly doc: string | null;
}

const FIELD_TYPES: readonly FieldType[] = [
  "string",
  "integer",
  "number",
  "boolean",
  "object",
  "array",
  "any",
];

/** An input field: `url: project.input("string")`. */
export function input(type: FieldType, options: InputOptions = {}): Field {
  return {
    kind: "input",
    type,
    required: options.required ?? true,
    sensitive: Boolean(options.sensitive),
    default: options.default !== undefined ? options.default : MISSING,
    createOnly: Boolean(options.createOnly),
    identifier: false,
    tags: Boolean(options.tags),
    doc: options.doc ?? null,
  };
}

/** An output field: `hook_id: project.output("string", { identifier: true })`. */
export function output(type: FieldType, options: OutputOptions = {}): Field {
  return {
    kind: "output",
    type,
    required: false,
    sensitive: Boolean(options.sensitive),
    default: MISSING,
    createOnly: false,
    identifier: Boolean(options.identifier),
    tags: false,
    doc: options.doc ?? null,
  };
}

/** The brand the worker host recognizes a type by (the host and the boundary may load two copies of this module). */
export const RESOURCE_BRAND: unique symbol = Symbol.for("buldoz.project.Resource") as never;

/**
 * Base class of a project provider's resource types (19 § Authoring).
 * Subclasses declare `static fields` and implement `create` and, optionally,
 * `read`, `update`, `delete`, `check`, `upgrade` and `list`. The type's name
 * is the class name (`hooks:Webhook`).
 */
export class Resource {
  static readonly [RESOURCE_BRAND] = true;
  /** The declared inputs and outputs, by property name (snake_case, 11 § names). */
  static fields: Record<string, Field> = {};
  /** Bumped on a breaking change to the state's shape, with `upgrade` (19 § State). */
  static schemaVersion = 1;
  /** `"state_only"` (default: the state row is the proof) or `"tags"`. */
  static ownership: "state_only" | "tags" = "state_only";
  /** `{ create: "PT10M", … }`: each operation's deadline when the node sets none. */
  static timeouts: Partial<Record<"create" | "update" | "delete", string>> | null = null;
  /** `false`: a replace deletes the old object first (the entry's `cbd_default`). */
  static createBeforeDestroy: boolean | null = null;
  /** One line describing the type (the entry's `description`). */
  static description: string | null = null;
}

/** A class the host serves: a `Resource` subclass (by its brand). */
export type ResourceClass = typeof Resource;

/** Is `value` a `Resource` subclass (not `Resource` itself)? */
export function isResourceClass(value: unknown): value is ResourceClass {
  if (typeof value !== "function") return false;
  const brand = (value as unknown as Record<symbol, unknown>)[RESOURCE_BRAND];
  return brand === true && !Object.prototype.hasOwnProperty.call(value, RESOURCE_BRAND);
}

/** Which of the 19 § Authoring operations `cls` implements. */
export function operationsOf(cls: ResourceClass): Operation[] {
  return OPERATIONS.filter((op) => typeof (cls.prototype as unknown as Values)[op] === "function");
}

// --------------------------------------------------------------------------- compilation

const FIELD_NAME = /^[a-z][a-z0-9_]*$/;
const TIMEOUT_OPS = ["create", "update", "delete"];
const DURATION = /^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/;

function sorted(values: Iterable<string>): string[] {
  // Python's sorted() on str: code point order (equal to UTF-16 order for the snake_case names allowed)
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function fieldsOf(cls: ResourceClass): [string, Field][] {
  const name = cls.name;
  const declared = cls.fields;
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) {
    throw new ProjectError(`${name}: static fields is an object of project.input(…) / project.output(…)`);
  }
  const out: [string, Field][] = [];
  for (const [prop, field] of Object.entries(declared)) {
    const where = `${name}.${prop}`;
    if (!field || (field.kind !== "input" && field.kind !== "output")) {
      throw new ProjectError(`${where}: declare fields with project.input(…) or project.output(…)`);
    }
    if (!FIELD_NAME.test(prop)) {
      throw new ProjectError(`${where}: a field name is snake_case ([a-z][a-z0-9_]*, 11 § names)`);
    }
    if (!FIELD_TYPES.includes(field.type)) {
      throw new ProjectError(
        `${where}: unsupported type ${JSON.stringify(field.type)} (use ${FIELD_TYPES.join(", ")})`,
      );
    }
    if (field.tags && (field.kind !== "input" || field.type !== "object")) {
      throw new ProjectError(`${where}: tags is for an object input (the tag map)`);
    }
    out.push([prop, field]);
  }
  return out;
}

/** Compile one declared type into a registry entry for namespace `ns` (the `[providers]` key). */
export function compileEntry(cls: ResourceClass, ns: string): Values {
  const name = cls.name;
  const fields = fieldsOf(cls);
  const ops = new Set(operationsOf(cls));
  if (!ops.has("create")) {
    throw new ProjectError(`${name}: a project resource implements create(desired, ctx) (19 § Authoring)`);
  }
  const schemaVersion = cls.schemaVersion;
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new ProjectError(`${name}: schemaVersion is a positive integer`);
  }
  const inputs = fields.filter(([, f]) => f.kind === "input");
  const outputs = fields.filter(([, f]) => f.kind === "output");
  const identifiers = outputs.filter(([, f]) => f.identifier).map(([n]) => n);
  if (!identifiers.length) {
    throw new ProjectError(
      `${name}: declare the primary identifier with project.output(type, { identifier: true })`,
    );
  }

  const properties: Values = {};
  const meta: Values = {};
  for (const [fieldName, field] of fields) {
    const prop: Values = field.type === "any" ? {} : { type: field.type };
    if (field.doc) prop.description = field.doc;
    properties[fieldName] = prop;
    const extra: Values = {};
    if (field.sensitive) extra.sensitive = true;
    if (field.default !== MISSING) extra.default = field.default;
    if (Object.keys(extra).length) meta[`/${fieldName}`] = extra;
  }

  const strategy = cls.ownership ?? "state_only";
  if (strategy !== "state_only" && strategy !== "tags") {
    throw new ProjectError(`${name}: ownership is "state_only" or "tags", not ${JSON.stringify(strategy)}`);
  }
  const tagFields = inputs.filter(([, f]) => f.tags).map(([n]) => n);
  if (strategy === "tags") {
    if (tagFields.length !== 1) {
      throw new ProjectError(
        `${name}: ownership = "tags" needs exactly one project.input("object", { tags: true }) field ` +
          "(the tag map the engine writes its markers in)",
      );
    }
    if (!ops.has("read") || !ops.has("list")) {
      throw new ProjectError(
        `${name}: ownership = "tags" needs read() and list() (the engine finds its objects by their markers)`,
      );
    }
  } else if (tagFields.length) {
    throw new ProjectError(`${name}.${tagFields[0]}: tags needs ownership = "tags"`);
  }

  const createOnly = ops.has("update")
    ? sorted(inputs.filter(([, f]) => f.createOnly).map(([n]) => n))
    : sorted(inputs.map(([n]) => n));
  const ownership: Values = strategy === "tags"
    ? {
      strategy: "tags",
      tag_property: [tagFields[0]],
      tag_format: "map",
      tag_on_create: true,
      tag_api: "inline",
      idempotency: "none",
    }
    : { strategy: "state_only", idempotency: "none" };
  const observe: Values = strategy === "tags"
    ? { bulk: true, selectors: ["by_ids", "by_owner"], tag_filter: "client", list_complete: true }
    : { bulk: false, selectors: ops.has("read") ? ["by_ids"] : [] };
  const entry: Values = {
    entry_version: "0.1",
    type: `${ns}:${name}`,
    schema: {
      type: "object",
      additionalProperties: false,
      properties,
      required: sorted(inputs.filter(([, f]) => f.required && f.default === MISSING).map(([n]) => n)),
    },
    identity: { primary: identifiers.map((n) => [n]), location: "global", assigned: "provider" },
    ownership,
    observe,
    names: Object.fromEntries(fields.map(([n]) => [`/${n}`, n])),
    read_only: sorted(outputs.map(([n]) => n)).map((n) => [n]),
    schema_version: schemaVersion,
  };
  if (createOnly.length) entry.create_only = createOnly.map((n) => [n]);
  const timeouts = cls.timeouts;
  if (timeouts !== null && timeouts !== undefined) {
    const valid = typeof timeouts === "object" && !Array.isArray(timeouts) &&
      Object.entries(timeouts).every(([op, v]) =>
        TIMEOUT_OPS.includes(op) && typeof v === "string" && DURATION.test(v)
      );
    if (!valid) {
      throw new ProjectError(
        `${name}: timeouts maps ${TIMEOUT_OPS.join(", ")} to ISO 8601 durations ("PT10M")`,
      );
    }
    if (Object.keys(timeouts).length) {
      entry.timeouts = Object.fromEntries(
        sorted(Object.keys(timeouts)).map((k) => [k, (timeouts as Values)[k]]),
      );
    }
  }
  const cbd = cls.createBeforeDestroy;
  if (cbd !== null && cbd !== undefined) {
    if (typeof cbd !== "boolean") {
      throw new ProjectError(`${name}: createBeforeDestroy is true, false or null`);
    }
    entry.cbd_default = cbd;
  }
  if (Object.keys(meta).length) entry.properties = meta;
  const doc = (cls.description ?? "").trim().split("\n")[0];
  if (doc) entry.description = doc.trim();
  return entry;
}

/** `{type ref: entry}` for the declared classes; refuses two types of the same name. */
export function compileEntries(classes: Iterable<ResourceClass>, ns: string): Record<string, Values> {
  const out: Record<string, Values> = {};
  const seen = new Set<string>();
  for (const cls of [...new Set(classes)].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (seen.has(cls.name)) {
      throw new ProjectError(`two resource types named ${JSON.stringify(cls.name)}: one type per name`);
    }
    seen.add(cls.name);
    const entry = compileEntry(cls, ns);
    out[entry.type] = entry;
  }
  return out;
}
