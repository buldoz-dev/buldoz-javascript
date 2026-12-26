/**
 * The provider protocol of a Deno project provider (engine spec 19 § The
 * worker): `buldoz.v1.Extension` and tfplugin6 `UpgradeResourceState` over
 * the project's `Resource` classes, with the semantics of buldoz-python's
 * `buldoz_provider.host` (its `ProjectExtension` over the registry-driven
 * `extension.Extension`, restricted to what a compiled project entry can
 * declare: provider-assigned identity, no composite, no LRO, `state_only` or
 * inline `map` tags):
 *
 * - `Describe`: the compiled entries (`TypeInfo.entry`) and their hashes,
 *   kind, contract 1, `max_inflight` 8, the generic ownership codec;
 * - `WhoAmI`: static (`project:<kind>`, empty identity), with the codec;
 *   `UpdateCredentials` is not served (`UNIMPLEMENTED`);
 * - `ObserveBatch`: `by_ids` through `read` (bulk types — `tags` ownership —
 *   one read per identifier too), `by_owner` through `list` filtered by the
 *   markers; a type without `read` is not observable (`Invalid`,
 *   `NotObservable`);
 * - `Identify`: `unknown_until_create` at plan; recover by `pid_expected`,
 *   identifier hint and markers;
 * - `Import`: `read`;
 * - `Apply`: create / update / delete with the project semantics (markers
 *   merged into the tag map, put-style tag writes that keep foreign keys,
 *   `prior` = last applied inputs over the last observed values, the
 *   action's deadline in `ctx.deadline`), sensitive inputs and outputs
 *   redacted from errors and from the worker's output; with action tags
 *   (`tags`, host/tags.ts) its lines carry the call's tag and its end line
 *   precedes the answer;
 * - every other `buldoz.v1` RPC answers `Invalid` (`NotServed`) or
 *   `UNIMPLEMENTED`, as the Python host.
 */
import { canonicalize, digest } from "../jcs.ts";
import {
  type Context,
  isSecret,
  type Log,
  ProviderError,
  type ResourceClass,
  type Secret,
  type Values,
} from "../provider.ts";
import { type Method, RpcError, Status } from "./grpc.ts";
import * as m from "./messages.ts";
import type { Message, Schema } from "./protobuf.ts";
import type { ActionTags } from "./tags.ts";

const REDACTED = "<redacted>";
/** Values shorter than this are not redacted from the output stream ("1", "true" would garble it). */
const MIN_REDACTED = 4;
const TRACEBACK_FRAMES = 5;
const EXPIRED_CREDENTIAL_CODES = new Set(["ExpiredToken", "ExpiredTokenException", "RequestExpired"]);
const MARKER_PREFIX = "buldoz:";
const RESERVED_TAG_PREFIX = "aws:";
const SPEC_ALLOWANCES = "19 § Allowances";

// --------------------------------------------------------------------------- failures (05 taxonomy)

/** A taxonomy error answered in the response (`CloudError` in buldoz-python). */
export class CloudError extends Error {
  constructor(
    readonly errorClass: string,
    readonly code: string,
    message: string,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "CloudError";
  }
}

function errorMessage(exc: CloudError): Message {
  const out: Message = {
    class: m.ERROR_CLASSES[exc.errorClass] ?? m.ERROR_CLASSES.Fatal,
    message: exc.message,
    raw: { code: exc.code, message: exc.message },
  };
  if (exc.retryAfter) {
    out.retry_after = {
      seconds: Math.trunc(exc.retryAfter),
      nanos: Math.trunc((exc.retryAfter % 1) * 1e9),
    };
  }
  if (EXPIRED_CREDENTIAL_CODES.has(exc.code)) out.refresh_credentials = true;
  return out;
}

// --------------------------------------------------------------------------- refusals (19 § Allowances)

/** What each `allow` key permits, as the Python guard words it. */
const HOW: Record<string, string> = {
  run: "starting processes needs `allow = { run = true }`",
  net: 'network access needs `allow.net` (`allow = { net = ["host", …] }` or `net = true`)',
  write: "writing outside the worker's temp dir needs `allow.write` listing the path " +
    '(`allow = { write = ["path", …] }`)',
  read:
    "reading outside the boundary, its `code` dirs and the worker's temp dir needs `allow.read` listing " +
    'the path (`allow = { read = ["path", …] }`)',
  env: "reading a variable the engine does not pass (`pass_env`, `env`) needs `allow.env` naming it " +
    '(`allow = { env = ["NAME", "PREFIX_*"] }`)',
  sys: "system information is never available to a project provider",
  ffi: "foreign functions are never available to a project provider",
  import: "importing remote modules beyond Deno's default hosts is not available to a project provider",
};

export const REFUSED = /Requires (read|write|net|run|env|sys|ffi|import) access to "?([^",]*)"?/;

/** Deno's refusal of a permission, as the refusal message of the `allow` key that permits it; null otherwise. */
export function refusal(kind: string, error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const match = REFUSED.exec(error.message);
  if (!match) return null;
  const [, access, target] = match;
  const what = target ? `${access} access to ${target}` : `${access} access`;
  return `buldoz project provider ${kind}: ${what} refused: ${HOW[access]} on [providers] ${kind} in ` +
    `buldoz.toml (${SPEC_ALLOWANCES})`;
}

// --------------------------------------------------------------------------- secrets (19 § Secrets)

function redact(text: string, secrets: Iterable<string>): string {
  const values = [...new Set([...secrets].filter((s) => s))].sort((a, b) => b.length - a.length);
  for (const value of values) text = text.split(value).join(REDACTED);
  return text;
}

/** Every string (and number) inside a sensitive value, for redaction. */
function sensitiveValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(sensitiveValues);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(sensitiveValues);
  if ((typeof value === "string" || typeof value === "number") && String(value)) return [String(value)];
  return [];
}

/** The sensitive values this worker has seen: what its output redacts, for the worker's life. */
export class SecretValues {
  #values = new Set<string>();
  #ordered: string[] = [];

  add(values: Iterable<string>): void {
    let fresh = false;
    for (const value of values) {
      if (value.length >= MIN_REDACTED && !this.#values.has(value)) {
        this.#values.add(value);
        fresh = true;
      }
    }
    if (fresh) this.#ordered = [...this.#values].sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    for (const value of this.#ordered) if (text.includes(value)) text = text.split(value).join(REDACTED);
    return text;
  }
}

// --------------------------------------------------------------------------- entries

/** The facts of a compiled entry the protocol acts on (buldoz-python's `registry.TypeSpec`). */
class TypeSpec {
  readonly properties: Set<string>;
  readonly primary: string[];
  readonly readOnly: Set<string>;
  readonly tagProperty: string | null;
  readonly selectors: Set<string>;
  readonly bulk: boolean;
  readonly assigned: string;
  readonly naturalKey: string[];

  constructor(readonly name: string, readonly entry: Values) {
    const top = (paths: unknown[][] | undefined) =>
      new Set((paths ?? []).filter((p) => p.length === 1).map((p) => String(p[0])));
    this.properties = new Set(Object.keys(entry.schema?.properties ?? {}));
    this.primary = (entry.identity.primary as unknown[][]).map((p) => String(p[0]));
    this.assigned = entry.identity.assigned;
    this.naturalKey = ((entry.identity.natural_key ?? []) as unknown[][]).map((p) => String(p[0]));
    this.readOnly = top(entry.read_only);
    const tag = entry.ownership?.tag_property;
    this.tagProperty = tag ? String(tag[0]) : null;
    this.selectors = new Set(entry.observe?.selectors ?? []);
    this.bulk = Boolean(entry.observe?.bulk);
  }

  meta(prop: string): Values {
    return this.entry.properties?.[`/${prop}`] ?? {};
  }

  sensitive(prop: string): boolean {
    return Boolean(this.meta(prop).sensitive);
  }
}

// --------------------------------------------------------------------------- helpers

function jv(value: unknown): Message {
  return { json: new TextEncoder().encode(JSON.stringify(value)) };
}

function fromJv(value: Message | undefined): unknown {
  return value && value.json.length ? JSON.parse(new TextDecoder().decode(value.json)) : null;
}

function isMapping(value: unknown): value is Values {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pathOf(name: string): Message {
  return { steps: [{ attribute_name: name }] };
}

function timestamp(ms: number): Message {
  return { seconds: Math.floor(ms / 1000), nanos: Math.round((ms % 1000) * 1e6) };
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A tag property's value (`map` or `list_kv`) as `{k: v}`. */
function tagMap(value: unknown): Record<string, string> {
  if (isMapping(value)) return { ...value };
  const out: Record<string, string> = {};
  for (const t of (Array.isArray(value) ? value : []) as Values[]) out[t.Key] = t.Value ?? "";
  return out;
}

/** The owned keys the program dropped (never a reserved `aws:` key). */
function droppedTags(owned: Iterable<string>, wanted: Record<string, string>): string[] {
  return sorted(
    new Set([...owned].filter((k) => !(k in wanted) && !k.toLowerCase().startsWith(RESERVED_TAG_PREFIX))),
  );
}

/** A put-style tag write: the object's tags without the dropped owned keys, plus the wanted ones (05 § Tags). */
function putTags(
  current: Record<string, string>,
  owned: Iterable<string>,
  wanted: Record<string, string>,
): Record<string, string> {
  const dropped = new Set(droppedTags(owned, wanted));
  const kept = Object.fromEntries(
    Object.entries(current).filter(([k]) =>
      !dropped.has(k) && !k.toLowerCase().startsWith(RESERVED_TAG_PREFIX)
    ),
  );
  return { ...kept, ...wanted };
}

/** `<kind>/<type>/<JCS of the identifier>` (19 § Plan and apply semantics). */
export function pidOf(kind: string, type: string, identifier: Values): string {
  return `${kind}/${type}/${canonicalize(identifier)}`;
}

function stackTail(error: Error): string {
  const frames = String(error.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l));
  return frames.slice(0, TRACEBACK_FRAMES).join("\n");
}

/** The value with its top-level `project.Secret`s unwrapped, and their names. */
function unwrap(outputs: Values): [Values, string[]] {
  const plain: Values = {};
  const marked: string[] = [];
  for (const [name, value] of Object.entries(outputs)) {
    if (value === undefined) continue;
    if (isSecret(value)) {
      marked.push(name);
      plain[name] = (value as Secret).value;
    } else {
      plain[name] = value;
    }
  }
  return [plain, sorted(marked)];
}

interface View {
  pid: string;
  type: string;
  identifier: Values;
  properties: Values;
  sensitive?: string[];
}

// --------------------------------------------------------------------------- the provider

export interface ProjectOptions {
  kind: string;
  classes: Map<string, ResourceClass>;
  entries: Record<string, Values>;
  tmp: string;
  root: string;
  code: readonly string[];
  secrets: SecretValues;
  log: Log;
  /** Tags each `Apply`'s lines (the declaration's `action_tags`, host/tags.ts); none: untagged. */
  tags?: ActionTags | null;
}

/** The services of one project provider (module doc). */
export class ProjectProvider {
  readonly kind: string;
  readonly specs: Map<string, TypeSpec>;
  readonly hashes: Record<string, string>;

  constructor(readonly options: ProjectOptions) {
    this.kind = options.kind;
    this.specs = new Map(
      Object.entries(options.entries).map(([name, entry]) => [name, new TypeSpec(name, entry)]),
    );
    this.hashes = Object.fromEntries(
      Object.entries(options.entries).map(([name, entry]) => [name, digest(entry)]),
    );
  }

  // -- the project's classes --------------------------------------------------------

  context(type: string, phase: string, config: Values, deadline: Date | null = null): Context {
    const o = this.options;
    return Object.freeze({
      kind: o.kind,
      type,
      phase,
      config,
      log: o.log,
      tmp: o.tmp,
      root: o.root,
      code: Object.freeze([...o.code]),
      deadline,
    });
  }

  has(type: string, op: string): boolean {
    const cls = this.options.classes.get(type);
    return cls !== undefined && typeof (cls.prototype as unknown as Values)[op] === "function";
  }

  /** `op` of `type`'s class on a fresh instance; failures as `CloudError` (module doc). */
  async call(type: string, op: string, args: unknown[], secrets: Iterable<string> = []): Promise<unknown> {
    const cls = this.options.classes.get(type);
    if (cls === undefined) {
      throw new CloudError("Invalid", "UnknownType", `unknown type ${JSON.stringify(type)}`);
    }
    const instance = new (cls as unknown as new () => Values)();
    const method = instance[op];
    if (typeof method !== "function") {
      throw new CloudError("Invalid", "NotImplemented", `${type} does not implement ${op}`);
    }
    const hidden = [...secrets];
    try {
      return await method.apply(instance, args);
    } catch (error) {
      if (error instanceof ProviderError) {
        throw new CloudError(
          error.errorClass,
          error.code,
          redact(error.message || error.name, hidden),
          error.retryAfter,
        );
      }
      if (error instanceof CloudError) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      const refused = refusal(this.kind, err);
      if (refused) {
        throw new CloudError(
          "Fatal",
          "PermissionError",
          redact(`${type}.${op} raised PermissionError: ${refused}`, hidden),
        );
      }
      const tail = stackTail(err);
      const message = `${type}.${op} raised ${err.name}: ${err.message}${tail ? "\n" + tail : ""}`;
      throw new CloudError("Fatal", "ProviderException", redact(message, hidden));
    }
  }

  spec(type: string): TypeSpec {
    const spec = this.specs.get(type);
    if (spec === undefined) throw new RpcError(Status.INVALID_ARGUMENT, `unknown type '${type}'`);
    return spec;
  }

  /** A view from the values an operation returned (declared properties only; sensitive inputs left out). */
  view(spec: TypeSpec, values: Values, sensitiveInputs = false): View {
    const unknown = sorted(Object.keys(values).filter((k) => !spec.properties.has(k)));
    if (unknown.length) {
      throw new CloudError(
        "Fatal",
        "UndeclaredField",
        `${spec.name}: the provider returned undeclared fields ${unknown.join(", ")}`,
      );
    }
    const missing = spec.primary.filter((k) =>
      values[k] === undefined || values[k] === null || values[k] === ""
    );
    if (missing.length) {
      throw new CloudError(
        "Fatal",
        "NoIdentifier",
        `${spec.name}: the provider returned no value for its identifier ${missing.join(", ")}`,
      );
    }
    const properties: Values = {};
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined || v === null) continue;
      if (sensitiveInputs || spec.readOnly.has(k) || !spec.sensitive(k)) properties[k] = v;
    }
    const identifier = Object.fromEntries(spec.primary.map((k) => [k, values[k]]));
    return { pid: pidOf(this.kind, spec.name, identifier), type: spec.name, identifier, properties };
  }

  async read(spec: TypeSpec, identifier: unknown, phase: string, config: Values): Promise<View> {
    if (!spec.selectors.size) {
      throw new CloudError(
        "Invalid",
        "NotObservable",
        `${spec.name} has no read: not observable (19 § Not observable resources)`,
      );
    }
    const values = await this.call(spec.name, "read", [identifier, this.context(spec.name, phase, config)]);
    if (values === null || values === undefined) {
      throw new CloudError("NotFound", "NotFound", `${spec.name} ${JSON.stringify(identifier)} is absent`);
    }
    if (!isMapping(values)) {
      throw new CloudError(
        "Fatal",
        "BadRead",
        `${spec.name}.read returned ${typeName(values)}, not an object`,
      );
    }
    return this.view(spec, { ...(isMapping(identifier) ? identifier : {}), ...values });
  }

  /** `by_owner` through `list`, filtered by the markers (a `tags` type). */
  async listOwned(
    spec: TypeSpec,
    wanted: Record<string, string>,
    phase: string,
    config: Values,
  ): Promise<View[]> {
    if (!(spec.tagProperty && spec.selectors.has("by_owner"))) {
      throw new CloudError("Invalid", "NotSupported", `${spec.name} cannot be listed by ['by_owner']`);
    }
    const found = await this.call(spec.name, "list", [this.context(spec.name, phase, config)]);
    const items: View[] = [];
    for await (const values of iterate(found)) {
      if (!isMapping(values)) {
        throw new CloudError("Fatal", "BadList", `${spec.name}.list yielded ${typeName(values)}`);
      }
      const tags = tagMap(values[spec.tagProperty]);
      if (Object.entries(wanted).every(([k, v]) => tags[k] === v)) items.push(this.view(spec, values));
    }
    return items;
  }

  // -- protocol pieces ----------------------------------------------------------------

  codec(): Message {
    return {
      keys: {
        managed_by: MARKER_PREFIX + "managed-by",
        stack: MARKER_PREFIX + "stack",
        address: MARKER_PREFIX + "address",
      },
      value_charset: "[\\s\\S]",
      value_max: 256,
      case_sensitive: true,
    };
  }

  instance(backend: Message | undefined): Values {
    const config = backend?.config ? fromJv(backend.config) : null;
    return isMapping(config) ? config : {};
  }

  marked(spec: TypeSpec, view: View): Message {
    const props = view.properties;
    const paths = sorted(Object.keys(props).filter((p) => spec.sensitive(p))).map(pathOf);
    const extra = sorted(new Set((view.sensitive ?? []).filter((n) => n in props && !spec.sensitive(n))));
    return { value: jv(props), sensitive_paths: [...paths, ...extra.map(pathOf)] };
  }

  observation(spec: TypeSpec, view: View, via: number): Message {
    return {
      pid: view.pid,
      identifier: jv(view.identifier),
      type: spec.name,
      properties: this.marked(spec, view),
      tags: spec.tagProperty ? tagMap(view.properties[spec.tagProperty]) : {},
      etag: "",
      observed_at: timestamp(Date.now()),
      via,
    };
  }

  done(spec: TypeSpec, view: View): Message {
    return {
      done: { pid: view.pid, identifier: jv(view.identifier), properties: this.marked(spec, view), etag: "" },
    };
  }

  identifierFromPid(spec: TypeSpec, pid: string): Values {
    const parts = splitPid(pid);
    if (parts.length !== 3 || parts[0] !== this.kind || parts[1] !== spec.name) {
      throw new CloudError("Invalid", "BadPid", `'${pid}' is not a pid of ${spec.name}`);
    }
    return JSON.parse(parts[2]);
  }

  // -- RPCs ------------------------------------------------------------------------------

  describe(): Message {
    const types: Record<string, Message> = {};
    for (const name of sorted(Object.keys(this.options.entries))) {
      types[name] = { registry_entry_hash: this.hashes[name], entry: jv(this.options.entries[name]) };
    }
    return {
      kind: this.kind,
      contract: 1,
      config_schema: jv({ type: "object" }),
      identity_config: [],
      types,
      // 05 § observe, silence timeout (Antoine 12-26): a Progress after every call of the project's code
      capabilities: { observe_progress: true },
      ownership_codec: this.codec(),
      pid_format: `${this.kind}/<type>/<JCS of the identifier>`,
      concurrency: { max_inflight: 8 },
    };
  }

  whoami(): Message {
    return { principal: `project:${this.kind}`, identity: {}, ownership_codec: this.codec() };
  }

  async *observeBatch(request: Message): AsyncGenerator<Message> {
    const config = this.instance(request.backend);
    const phase = m.PHASE_NAMES[request.phase] ?? "observe";
    for (const req of request.requests as Message[]) {
      const spec = this.spec(req.type);
      const rid = req.request_id;
      let steps = 0;
      const progress = (): Message => ({ request_id: rid, progress: { steps: ++steps } });
      try {
        yield* this.#observeOne(rid, spec, req, phase, config, progress);
      } catch (error) {
        if (!(error instanceof CloudError)) throw error;
        yield { request_id: rid, partial: { error: errorMessage(error) } };
      }
      yield { request_id: rid, done: {} };
    }
  }

  async *#observeOne(
    rid: number,
    spec: TypeSpec,
    req: Message,
    phase: string,
    config: Values,
    progress: () => Message,
  ): AsyncGenerator<Message> {
    if (req.by_ids || req.by_natural_key) {
      const which = req.by_ids ? "by_ids" : "by_natural_key";
      const values = ((req.by_ids ? req.by_ids.identifiers : req.by_natural_key.keys) as Message[]).map(
        fromJv,
      );
      // a bulk type's by_ids lists one read per identifier, as without a list API (Observation via BULK)
      const via = spec.bulk && spec.selectors.has(which) ? m.VIA_BULK : m.VIA_READ;
      if (
        which === "by_natural_key" && via === m.VIA_READ &&
        !values.every((v) => isMapping(v) && spec.primary.every((k) => k in v))
      ) {
        throw new CloudError(
          "Invalid",
          "NaturalKeyNotIdentifier",
          `${spec.name}: no list API, and its natural key is not its identifier`,
        );
      }
      const views: View[] = [];
      const absent: unknown[] = [];
      for (const value of values) {
        const identifier = which === "by_ids"
          ? value
          : Object.fromEntries(spec.primary.map((k) => [k, (value as Values)[k]]));
        try {
          const view = await this.read(spec, identifier, phase, config);
          yield progress(); // the call answered: a step of the request (05 § observe)
          if (via === m.VIA_READ) yield { request_id: rid, observation: this.observation(spec, view, via) };
          else views.push(view);
        } catch (error) {
          if (!(error instanceof CloudError) || error.errorClass !== "NotFound") throw error;
          if (via === m.VIA_READ) yield { request_id: rid, absent: { identifier: jv(identifier) } };
          else absent.push(identifier);
        }
      }
      for (const view of views) yield { request_id: rid, observation: this.observation(spec, view, via) };
      for (const identifier of absent) yield { request_id: rid, absent: { identifier: jv(identifier) } };
      return;
    }
    if (req.by_owner) {
      const wanted = {
        [MARKER_PREFIX + "managed-by"]: req.by_owner.encoded_store_id,
        [MARKER_PREFIX + "stack"]: req.by_owner.encoded_stack,
      };
      const views = await this.listOwned(spec, wanted, phase, config);
      yield progress();
      for (const view of views) {
        yield { request_id: rid, observation: this.observation(spec, view, m.VIA_BULK) };
      }
      return;
    }
    const which = ["children_of", "unowned_since", "inventory"].filter((k) => req[k]);
    throw new CloudError(
      "Invalid",
      "NotSupported",
      `${spec.name} cannot be listed by ['${which[0] ?? "?"}']`,
    );
  }

  async identify(request: Message): Promise<Message> {
    const spec = this.spec(request.type);
    const desired = (fromJv(request.desired) ?? {}) as Values;
    if (request.mode === m.MODE_PLAN) {
      if (spec.assigned !== "derived" || !spec.primary.every((k) => k in desired)) {
        return { unknown_until_create: {} };
      }
      const identifier = Object.fromEntries(spec.primary.map((k) => [k, desired[k]]));
      return { found: { pid: pidOf(this.kind, spec.name, identifier), identifier: jv(identifier) } };
    }
    const config = this.instance(request.backend);
    const phase = m.PHASE_NAMES[request.phase] ?? "observe";
    const candidates = new Map<string, View>();
    const read = async (identifier: unknown) => {
      try {
        const view = await this.read(spec, identifier, phase, config);
        candidates.set(view.pid, view);
      } catch (error) {
        if (!(error instanceof CloudError) || error.errorClass !== "NotFound") throw error;
      }
    };
    try {
      if (request.pid_expected) await read(this.identifierFromPid(spec, request.pid_expected));
      const hint = fromJv(request.identifier_hint);
      if (hint) await read(hint);
      const ownership = request.ownership_tags as Record<string, string>;
      if (Object.keys(ownership).length && spec.tagProperty && spec.selectors.has("by_owner") && spec.bulk) {
        for (const view of await this.listOwned(spec, ownership, phase, config)) {
          candidates.set(view.pid, view);
        }
      }
      if (
        spec.naturalKey.length && spec.naturalKey.every((k) => k in desired) &&
        sorted(spec.naturalKey).join() === sorted(spec.primary).join()
      ) {
        await read(Object.fromEntries(spec.naturalKey.map((k) => [k, desired[k]])));
      }
    } catch (error) {
      if (error instanceof CloudError) return { error: errorMessage(error) };
      throw error;
    }
    const excluded = new Set(request.exclude_pids as string[]);
    const found = sorted(candidates.keys()).filter((pid) => !excluded.has(pid))
      .map((pid) => ({ pid, identifier: jv(candidates.get(pid)!.identifier) }));
    if (!found.length) return { not_found: {} };
    if (found.length > 1) return { ambiguous: { candidates: found } };
    return { found: found[0] };
  }

  async import(request: Message): Promise<Message> {
    const spec = this.spec(request.type);
    try {
      const phase = m.PHASE_NAMES[request.phase] ?? "observe";
      const view = await this.read(spec, fromJv(request.identifier), phase, this.instance(request.backend));
      return { observation: this.observation(spec, view, m.VIA_READ) };
    } catch (error) {
      if (error instanceof CloudError) return { error: errorMessage(error) };
      throw error;
    }
  }

  async apply(request: Message): Promise<Message> {
    const tags = this.options.tags;
    if (tags) return await tags.run(request.client_token, () => this.#serveApply(request));
    return await this.#serveApply(request);
  }

  async #serveApply(request: Message): Promise<Message> {
    const spec = this.spec(request.type);
    try {
      return await this.#apply(spec, request);
    } catch (error) {
      if (error instanceof CloudError) return { error: errorMessage(error) };
      throw error;
    }
  }

  #writable(spec: TypeSpec, desired: Values): Values {
    return Object.fromEntries(
      Object.entries(desired).filter(([k]) => !spec.readOnly.has(k) && k !== spec.tagProperty),
    );
  }

  #owned(spec: TypeSpec, prior: Message | undefined): string[] {
    if (prior?.owned_tags?.length) return sorted(prior.owned_tags);
    const applied = (fromJv(prior?.applied) ?? {}) as Values;
    return sorted(Object.keys(tagMap(applied[spec.tagProperty ?? ""])));
  }

  #seenOutputs(spec: TypeSpec, outputs: Values, marked: Iterable<string>): void {
    const names = new Set(marked);
    this.options.secrets.add(
      Object.entries(outputs).filter(([n]) => names.has(n) || spec.sensitive(n)).flatMap(([, v]) =>
        sensitiveValues(v)
      ),
    );
  }

  async #apply(spec: TypeSpec, request: Message): Promise<Message> {
    const desired = Object.fromEntries(
      Object.entries((fromJv(request.desired) ?? {}) as Values).filter(([, v]) => v !== null),
    );
    const identifier = fromJv(request.identifier);
    const applied = (fromJv(request.prior?.applied) ?? {}) as Values;
    const observed = (fromJv(request.prior?.observed) ?? {}) as Values;
    const prior = { ...observed, ...applied }; // inputs as last applied over the last observed values
    const deadline = request.deadline
      ? new Date(request.deadline.seconds * 1000 + Math.floor(request.deadline.nanos / 1e6))
      : null;
    const ctx = this.context(spec.name, "apply", this.instance(request.backend), deadline);
    const secrets = Object.entries(desired).filter(([n]) => spec.sensitive(n)).flatMap(([, v]) =>
      sensitiveValues(v)
    );
    this.options.secrets.add(secrets); // redacted from the worker's output from now on (19 § Secrets)
    const tag = spec.tagProperty;
    const ownership: Record<string, string> = tag ? { ...request.ownership_tags } : {};

    if (request.op === m.OP_CREATE) {
      const props = this.#writable(spec, desired);
      if (tag) props[tag] = { ...tagMap(desired[tag]), ...ownership };
      const returned = await this.call(spec.name, "create", [props, ctx], secrets);
      if (!isMapping(returned)) {
        throw new CloudError(
          "Fatal",
          "BadCreate",
          `${spec.name}.create returned ${typeName(returned)}, not an object of outputs`,
        );
      }
      const [outputs, marked] = unwrap(returned);
      this.#seenOutputs(spec, outputs, marked);
      return this.done(spec, { ...this.view(spec, { ...props, ...outputs }), sensitive: marked });
    }

    if (request.op === m.OP_DELETE) {
      const pid = isMapping(identifier) ? pidOf(this.kind, spec.name, identifier) : "";
      if (this.has(spec.name, "delete")) await this.call(spec.name, "delete", [identifier, prior, ctx]);
      return { done: { pid } };
    }

    if (request.op !== m.OP_UPDATE) throw new CloudError("Invalid", "BadOp", `op ${request.op}`);
    if (!this.has(spec.name, "update")) {
      throw new CloudError(
        "Invalid",
        "NoUpdate",
        `${spec.name} has no update: every input is create_only (its changes are replaces)`,
      );
    }
    const props = this.#writable(spec, desired);
    if (tag) {
      const wanted = { ...tagMap(desired[tag]), ...ownership };
      props[tag] = putTags(tagMap(observed[tag]), this.#owned(spec, request.prior), wanted);
    }
    const returned = await this.call(spec.name, "update", [identifier, props, prior, ctx], secrets);
    if (returned !== null && returned !== undefined && !isMapping(returned)) {
      throw new CloudError(
        "Fatal",
        "BadUpdate",
        `${spec.name}.update returned ${typeName(returned)}, not an object of outputs`,
      );
    }
    const [outputs, marked] = unwrap((returned ?? {}) as Values);
    this.#seenOutputs(spec, outputs, marked);
    // an output kept from before stays sensitive when it was (a sealed value comes back as its marker)
    const before = Object.fromEntries(
      Object.entries(observed).filter(([k]) => spec.readOnly.has(k) && !(k in outputs)),
    );
    marked.push(...sorted(Object.keys(before).filter((k) => isMapping(before[k]) && "$t" in before[k])));
    const view = this.view(spec, {
      ...before,
      ...(isMapping(identifier) ? identifier : {}),
      ...props,
      ...outputs,
    });
    return this.done(spec, { ...view, sensitive: marked });
  }

  /** tfplugin6 `UpgradeResourceState` (19 § State). */
  async upgrade(request: Message): Promise<Message> {
    const refused = (summary: string, detail: string): Message => ({
      diagnostics: [{ severity: m.DIAGNOSTIC_ERROR, summary, detail }],
    });
    const name = request.type_name as string;
    const cls = this.options.classes.get(name);
    if (cls === undefined) return refused("Invalid: UnknownResourceType", name);
    let state: unknown;
    try {
      state = request.raw_state?.json?.length
        ? JSON.parse(new TextDecoder().decode(request.raw_state.json))
        : {};
    } catch (error) {
      return refused("Invalid: StoredState", String((error as Error).message ?? error));
    }
    const version = Number(request.version);
    const current = Number(cls.schemaVersion);
    if (version > current) {
      return refused(
        "Invalid: StateNewerThanCode",
        `${name}: the state was written with schema_version ${version}, the provider code declares ${current}: ` +
          "provider code older than its state (19 § State)",
      );
    }
    if (version < current) {
      if (!this.has(name, "upgrade")) {
        return refused(
          "Invalid: NoUpgrade",
          `${name}: schema_version ${current} but no upgrade(state, from_version) for a state of version ${version}`,
        );
      }
      try {
        state = await this.call(name, "upgrade", [{ ...(state as Values) }, version]);
      } catch (error) {
        if (error instanceof CloudError) return refused(`${error.errorClass}: ${error.code}`, error.message);
        throw error;
      }
      if (!isMapping(state)) {
        return refused("Fatal: BadUpgrade", `${name}.upgrade returned ${typeName(state)}, not an object`);
      }
    }
    return { upgraded_state: { json: new TextEncoder().encode(JSON.stringify(state)) } };
  }

  // -- the gRPC methods ---------------------------------------------------------------------

  methods(): Record<string, Method> {
    const ext = "/buldoz.v1.Extension/";
    const unary = (
      request: Schema,
      response: Schema,
      handle: (r: Message) => Message | Promise<Message>,
    ): Method => ({ kind: "unary", request, response, handle });
    const notServed = (rpc: string) => {
      throw new RpcError(Status.UNIMPLEMENTED, `a project provider does not serve ${rpc}`);
    };
    const out: Record<string, Method> = {
      [`${ext}Describe`]: unary(m.DescribeRequest, m.DescribeResponse, () => this.describe()),
      [`${ext}WhoAmI`]: unary(m.WhoAmIRequest, m.WhoAmIResponse, () => this.whoami()),
      [`${ext}UpdateCredentials`]: unary({}, {}, () => {
        throw new RpcError(
          Status.UNIMPLEMENTED,
          "a project provider holds no cloud identity: UpdateCredentials is never sent (19 § The worker)",
        );
      }),
      [`${ext}ObserveBatch`]: {
        kind: "server_stream",
        request: m.ObserveBatchRequest,
        response: m.ObserveBatchResponse,
        handle: (r) => this.observeBatch(r),
      },
      [`${ext}Identify`]: unary(m.IdentifyRequest, m.IdentifyResponse, (r) => this.identify(r)),
      [`${ext}Import`]: unary(m.ImportRequest, m.ImportResponse, (r) => this.import(r)),
      [`${ext}Apply`]: unary(m.ApplyRequest, m.OperationResult, (r) => this.apply(r)),
      "/tfplugin6.Provider/UpgradeResourceState": unary(
        m.UpgradeResourceStateRequest,
        m.UpgradeResourceStateResponse,
        (r) => this.upgrade(r),
      ),
    };
    // what the Python host answers through its cloud API's refusal: an Error in the response
    const ops: Record<string, string> = {
      Poll: "poll",
      Events: "events",
      PutSecret: "put_secret",
      SecretMeta: "secret_meta",
      GetSecret: "get_secret",
      WrapKey: "kms_wrap",
      UnwrapKey: "kms_unwrap",
      OwnedTypes: "owned_types",
    };
    for (const [rpc, { request, response }] of Object.entries(m.NOT_SERVED)) {
      out[`${ext}${rpc}`] = unary(request, response, (r) => {
        if (rpc === "Poll") this.spec(r.type);
        const error = new CloudError("Invalid", "NotServed", `a project provider does not serve ${ops[rpc]}`);
        return { error: errorMessage(error) };
      });
    }
    for (const rpc of ["Permissions", "RenderPermissionDocuments", "CheckPermissions"]) {
      out[`${ext}${rpc}`] = unary({}, {}, () => notServed(rpc));
    }
    out[`${ext}CallFunctions`] = unary({}, {}, () => {
      throw new RpcError(Status.UNIMPLEMENTED, "this provider declares no functions");
    });
    return out;
  }
}

/** `pid.split("/", 2)` in Python: at most three parts, the last one keeping its slashes. */
function splitPid(pid: string): string[] {
  const first = pid.indexOf("/");
  if (first < 0) return [pid];
  const second = pid.indexOf("/", first + 1);
  if (second < 0) return [pid.slice(0, first), pid.slice(first + 1)];
  return [pid.slice(0, first), pid.slice(first + 1, second), pid.slice(second + 1)];
}

function typeName(value: unknown): string {
  if (value === null || value === undefined) return "nothing";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

async function* iterate(value: unknown): AsyncGenerator<unknown> {
  if (value === null || value === undefined) return;
  if (typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
    yield* value as AsyncIterable<unknown>;
  } else if (
    typeof (value as Iterable<unknown>)[Symbol.iterator] === "function" && typeof value !== "string"
  ) {
    yield* value as Iterable<unknown>;
  } else {
    throw new CloudError("Fatal", "BadList", `list returned ${typeName(value)}, not an iterable`);
  }
}
