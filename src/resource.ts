/**
 * Resources and providers (12 § A2, § A6, § B2, § B4, § B6).
 *
 * Resource classes are built at runtime from the registry bundle the engine
 * names in `hello` (registry.ts), one per type, on first use: there are no
 * generated per-provider classes. Properties are given in camelCase (the
 * bundle's `names`, see `jsName`), validated at construction with the
 * caller's origin; the IR node is built at construction too, so errors point
 * at the user's line. Attributes are read through a Proxy (`bucket.arn`,
 * `bucket.id` = the primary identifier) as `Output`s.
 */
import { BuldozError } from "./errors.ts";
import { nodeOrigin } from "./origin.ts";
import { Adopt, type Alias, checkOptions, type Options, timeoutsToIR } from "./options.ts";
import {
  CEL_JSON_ESCAPE,
  CEL_JSON_VALUE,
  END,
  isPlainObject,
  type Marks,
  Output,
  RESOURCE,
  START,
  stripPrivate,
  toIR,
} from "./output.ts";
import {
  bundle,
  camelToSnake,
  didYouMean,
  isProjectNamespace,
  jsName,
  pointer,
  TypeInfo,
} from "./registry.ts";
import { checkDeferredRequired, method, refuseHandle } from "./compound.ts";
import { functionsOf, isFunctionRef } from "./functions.ts";
import { arm, hello, type Json, program } from "./state.ts";
import {
  checkNotInside,
  componentPrefix,
  componentsOf,
  inheritedOptions,
  movedFromAliases,
  parentOf,
  prefixOf,
  providersOf,
} from "./components.ts";
import { Config } from "./config.ts";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const KEY = /^[A-Za-z0-9_.@+=-]+$/;
const CREDENTIAL_ARGS = new Set([
  "profile",
  "access_key",
  "secret_key",
  "token",
  "assume_role",
  "assume_roles",
  "shared_credentials_files",
  "shared_config_files",
  "assume_role_with_web_identity",
  "credentials",
]);
const DEFAULT_PARTITION: Record<string, string> = { aws: "aws" };

export function addressSegment(name: unknown, key: unknown, origin: Json): string {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new BuldozError(
      `invalid resource name ${
        JSON.stringify(name)
      }: use letters, digits, '_', '.', '-' and start with a letter ` +
        "or digit (12 § A2; names are never rewritten)",
      origin,
      "fe.invalid_name",
    );
  }
  if (key === undefined || key === null) return name;
  if (typeof key !== "string" || !KEY.test(key)) {
    throw new BuldozError(
      `invalid key ${JSON.stringify(key)}: allowed characters are letters, digits and _.@+=- (01)`,
      origin,
      "fe.invalid_name",
    );
  }
  return `${name}:${key}`;
}

export function checkNoToken(value: unknown, what: string, origin: Json): void {
  if (
    value instanceof Output || (typeof value === "string" && (value.includes(START) || value.includes(END)))
  ) {
    throw new BuldozError(
      `${what} cannot depend on a value known only at apply (12 § A3)`,
      origin,
      "fe.unknown_in_name",
    );
  }
  if (isPlainObject(value)) { for (const v of Object.values(value)) checkNoToken(v, what, origin); }
}

// ============================================================================ providers

/** A backend instance of one namespace (12 § B6); emitted as IR backend `<ns>.<name>`. */
export class Provider {
  readonly ns: string;
  readonly backendId: string;
  readonly config: Record<string, Json>;
  readonly defaultTags: Record<string, Json>;
  readonly origin: Json;

  constructor(
    ns: string,
    resourceName: string,
    config: Record<string, Json> = {},
    origin: Json = nodeOrigin(),
  ) {
    checkNoToken(resourceName, "a provider name", origin);
    addressSegment(resourceName, null, origin);
    // camelCase (Pulumi TypeScript) and snake_case keys both reach the IR in snake_case
    const given: Record<string, Json> = {};
    for (const [k, v] of Object.entries(config ?? {})) {
      if (v !== undefined && v !== null) given[camelToSnake(k)] = v;
    }
    for (const arg of Object.keys(given).sort()) {
      if (CREDENTIAL_ARGS.has(arg)) {
        throw new BuldozError(
          `${ns}.Provider(${arg}): credentials are not part of the program; configure them per phase in ` +
            "buldoz.toml (10, 12 § B6)",
          origin,
          "fe.unsupported",
        );
      }
    }
    let defaultTags = given.default_tags ?? {};
    delete given.default_tags;
    if (isPlainObject(defaultTags) && Object.keys(defaultTags).length === 1 && "tags" in defaultTags) {
      defaultTags = defaultTags.tags;
    }
    const allowed = given.allowed_account_ids;
    delete given.allowed_account_ids;
    if (allowed !== undefined) {
      if (!Array.isArray(allowed) || allowed.length !== 1) {
        throw new BuldozError(
          "allowedAccountIds must name exactly one account (it becomes the backend's account)",
          origin,
          "fe.invalid_option",
        );
      }
      given.account ??= allowed[0];
    }
    for (const [key, value] of Object.entries(given)) checkNoToken(value, `provider config '${key}'`, origin);
    // a project provider's backend config is what the program sets, nothing implied (engine spec 19)
    if (!isProjectNamespace(ns)) given.partition ??= DEFAULT_PARTITION[ns] ?? ns;
    this.ns = ns;
    this.backendId = `${ns}.${resourceName}`;
    this.config = given;
    this.defaultTags = { ...defaultTags };
    this.origin = origin;
    const state = program();
    if (state.providers.has(this.backendId)) {
      throw new BuldozError(`provider ${this.backendId} is declared twice`, origin, "fe.duplicate_provider");
    }
    state.providers.set(this.backendId, this);
    arm();
  }

  ir(): Json {
    const config: Record<string, Json> = {};
    for (const key of Object.keys(this.config).sort()) config[key] = this.config[key];
    return { kind: this.ns, config };
  }
}

export function defaultProvider(ns: string, origin: Json): Provider {
  const state = program();
  const defaultId = `${ns}.default`;
  if (state.providers.has(defaultId)) return state.providers.get(defaultId);
  const config = new Config(ns);
  const region = config.get("region");
  const account = config.get("account");
  if (region !== undefined || account !== undefined) {
    const values: Record<string, Json> = {};
    if (region !== undefined) values.region = region;
    if (account !== undefined) values.account = account;
    const partition = config.get("partition");
    if (partition !== undefined) values.partition = partition;
    const tags = config.getObject("default_tags");
    if (tags && Object.keys(tags).length) values.default_tags = tags;
    return new Provider(ns, "default", values, origin);
  }
  const declared = [...state.providers.values()].filter((p) => p.ns === ns);
  if (declared.length === 1) return declared[0];
  if (!declared.length) {
    // a project provider needs no declaration: the backend {kind: ns, config: {}} (engine spec 19 § Types and
    // the registry)
    if (isProjectNamespace(ns)) return new Provider(ns, "default", {}, origin);
    throw new BuldozError(
      `no ${ns} provider: declare new ${ns}.Provider(...) or set config keys ${ns}:region/${ns}:account (12 § B6)`,
      origin,
      "fe.no_provider",
    );
  }
  throw new BuldozError(
    `several ${ns} providers (${declared.map((p) => p.backendId).sort().join(", ")}) and no default ` +
      `(${ns}:region / ${ns}:account): pass {provider: …} in the options (12 § B6)`,
    origin,
    "fe.ambiguous_provider",
  );
}

// ============================================================================ schema checks

function checkPropertyNames(info: TypeInfo, given: Record<string, Json>, origin: Json): void {
  const problems: string[] = [];
  let unexplained = false;
  const declared = info.schema.properties ?? {};
  for (const name of Object.keys(given)) {
    if (info.top.has(name) || name in declared) continue;
    let hint: string;
    if (info.aliases.has(name)) {
      const snake = info.names["/" + info.aliases.get(name)];
      hint = `; did you mean '${snake ? jsName(snake) : info.aliases.get(name)}'? (Pulumi-classic name)`;
    } else {
      hint = didYouMean(name, info.top.keys(), info.naming);
    }
    unexplained ||= !hint;
    problems.push(`'${name}'${hint}`);
  }
  if (!problems.length) return;
  const settable = [...info.top].filter(([, reg]) => !info.isReadOnly([reg])).map(([js]) => js).sort();
  let message = problems.length === 1
    ? `${info.typeName} has no property ${problems[0]}\n  properties: ${settable.join(", ")}`
    : [
      `${info.typeName} has no properties:`,
      ...problems.map((p) => `  - ${p}`),
      `  properties: ${settable.join(", ")}`,
    ]
      .join("\n");
  const description = info.entry.description;
  if (unexplained && typeof description === "string" && description && description !== info.typeName) {
    message += `\n  type notes: ${description}`;
  }
  throw new BuldozError(message, origin, "fe.unknown_property");
}

function checkDerivedIdentity(info: TypeInfo, properties: Record<string, Json>, origin: Json): void {
  if (info.entry.identity?.assigned !== "derived") return;
  const derived = info.entry.derive ?? {};
  for (const path of info.primaryPaths) {
    const name = path[0];
    if (path.length !== 1 || name in properties || name in derived || info.isReadOnly([name])) continue;
    const snake = info.names["/" + name];
    throw new BuldozError(
      `${info.typeName}: set '${
        snake ? jsName(snake) : name
      }': the identifier is derived from it and the registry ` +
        "declares no autoname for it (e.g. a name built from getStack())",
      origin,
      "fe.missing_required",
    );
  }
}

/** A JSON text for an object/array property is decoded (Pulumi-classic `policy: JSON.stringify({...})`). */
function jsonTextAsStructure(info: TypeInfo, name: string, value: Json): Json {
  const expected = info.resolve(info.schema.properties?.[name] ?? {}).type;
  if (expected !== "object" && expected !== "array") return value;
  let text = value;
  let sensitive = false;
  if (value instanceof Output) {
    sensitive = value._sensitive;
    if (value._known) {
      text = value._value;
    } else if (isPlainObject(value._value) && value._value.$t === "interp") {
      text = value._value.parts.map(jsonPart).join("");
    } else {
      return value;
    }
  }
  if (typeof text !== "string" || text.trimStart().slice(0, 1) !== (expected === "object" ? "{" : "[")) {
    return value;
  }
  let decoded: Json;
  try {
    decoded = JSON.parse(text);
  } catch {
    return value;
  }
  if (expected === "object" ? !isPlainObject(decoded) : !Array.isArray(decoded)) return value;
  return sensitive ? Output.secret(decoded) : decoded;
}

function jsonPart(part: Json): string {
  if (typeof part === "string") return part;
  part = stripPrivate(part);
  if (
    isPlainObject(part) && part.$t === "cel" && (part.src === CEL_JSON_ESCAPE || part.src === CEL_JSON_VALUE)
  ) {
    const token = new Output(part.env.v, { known: false })._token();
    return part.src === CEL_JSON_ESCAPE ? token : `"${token}"`;
  }
  return new Output(part, { known: false })._token();
}

function patternMatches(pattern: string, value: string): boolean | null {
  // Registry patterns are ECMA-262 (JSON Schema): JavaScript reads them natively.
  for (const flags of ["u", ""]) {
    try {
      return new RegExp(pattern, flags).test(value);
    } catch {
      // try without the unicode flag, then skip the check
    }
  }
  return null;
}

const KINDS: Record<string, (v: Json) => boolean> = {
  string: (v) => typeof v === "string",
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  number: (v) => typeof v === "number",
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => isPlainObject(v),
};

function kindName(v: Json): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function checkLiteral(info: TypeInfo, schema: Json, value: Json, path: Json[], origin: Json): void {
  if (isPlainObject(value) && "$t" in value) return;
  const where = info.display(path);
  const expected = schema.type;
  if (typeof expected === "string" && expected in KINDS && !KINDS[expected](value)) {
    let hint = "";
    if ((expected === "object" || expected === "array") && typeof value === "string") {
      hint =
        `: pass the ${expected} itself (CloudFormation JSON properties take the structure; a JSON text is ` +
        "only decoded when it is a literal or built with apply())";
    } else if (expected === "array" && !isPlainObject(value)) {
      hint = `: wrap it in an array ([${where.split(".").pop()}])`;
    }
    throw new BuldozError(
      `${info.typeName}: ${where} must be ${expected}, got ${kindName(value)}${hint}`,
      origin,
      "fe.invalid_value",
    );
  }
  if (
    Array.isArray(schema.enum) && !schema.enum.some((e: Json) => JSON.stringify(e) === JSON.stringify(value))
  ) {
    throw new BuldozError(
      `${info.typeName}: ${where} must be one of ${JSON.stringify(schema.enum)}, got ${
        JSON.stringify(value)
      }`,
      origin,
      "fe.invalid_value",
    );
  }
  if (typeof value === "string" && !value.includes(START) && !value.includes(END)) {
    if (typeof schema.pattern === "string" && patternMatches(schema.pattern, value) === false) {
      throw new BuldozError(
        `${info.typeName}: ${where} '${value}' does not match ${schema.pattern}`,
        origin,
        "fe.invalid_value",
      );
    }
    const length = [...value].length;
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      throw new BuldozError(
        `${info.typeName}: ${where} is longer than ${schema.maxLength}`,
        origin,
        "fe.invalid_value",
      );
    }
    if (schema.minLength !== undefined && length < schema.minLength) {
      throw new BuldozError(
        `${info.typeName}: ${where} is shorter than ${schema.minLength}`,
        origin,
        "fe.invalid_value",
      );
    }
  }
  if (typeof value === "number") {
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw new BuldozError(
        `${info.typeName}: ${where} must be <= ${schema.maximum}`,
        origin,
        "fe.invalid_value",
      );
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new BuldozError(
        `${info.typeName}: ${where} must be >= ${schema.minimum}`,
        origin,
        "fe.invalid_value",
      );
    }
  }
}

/** IR value with program keys mapped to registry names, checked against the schema. */
export function convert(info: TypeInfo, value: Json, path: Json[], origin: Json): Json {
  const schema = info.schemaAt(path);
  if (isPlainObject(value) && !("$t" in value)) {
    const declared = schema.properties ?? {};
    const closed = schema.additionalProperties === false && Object.keys(declared).length > 0;
    const out: Record<string, Json> = {};
    for (const [key, item] of Object.entries(value)) {
      let name = info.childName(path, key);
      if (name === null && key in declared) name = key;
      if (name === null) {
        if (closed) {
          throw new BuldozError(
            `${info.typeName}: unknown key '${key}' in ${info.display(path)}` +
              didYouMean(key, info.childCandidates(path)),
            origin,
            "fe.unknown_property",
          );
        }
        name = key;
      }
      out[name] = convert(info, item, [...path, name], origin);
    }
    if (path.length) {
      for (const required of schema.required ?? []) {
        if (!(required in out) && !info.addPointers.has(pointer([...path, required]))) {
          throw new BuldozError(
            `${info.typeName}: missing '${info.display([...path, required]).split(".").pop()}' in ${
              info.display(path)
            }`,
            origin,
            "fe.missing_required",
          );
        }
      }
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item, i) => convert(info, item, [...path, i], origin));
  checkLiteral(info, schema, value, path, origin);
  return value;
}

// ============================================================================ resources

/** What the front-end keeps of a declared resource (`state.resources`). */
export interface ResourceState {
  name: string;
  key: string | undefined;
  address: string;
  origin: Json;
  info: TypeInfo;
  node: Json;
  provider: Provider;
  ref(path: Json[]): Json;
  filled?: Map<string, string>; // 12 § A9: property -> what filled it (set…/add…)
  dependsOnComponents?: string[]; // 12 § B5: prefixes of the components in dependsOn, expanded when synth ends
}

const ATTRIBUTES: ProxyHandler<Resource> = {
  get(target, prop, receiver) {
    if (typeof prop === "symbol" || prop in target) return Reflect.get(target, prop, receiver);
    if (prop === "then" || prop === "toJSON") return undefined; // not a promise; JSON.stringify sees the object
    const state = target[RESOURCE] as ResourceState;
    return method(state, prop) ?? attribute(state, prop); // 12 § A9: setX / addX first
  },
};

function attribute(state: ResourceState, prop: string): Output<Json> {
  const info = state.info;
  let name = info.top.get(prop) ?? null;
  if (name === null && prop in (info.schema.properties ?? {})) name = prop;
  if (name === null) {
    if (prop === "id") return identifier(state);
    throw new BuldozError(
      `${info.typeName} has no attribute '${prop}'${didYouMean(prop, info.top.keys(), info.naming)}\n` +
        `  attributes: id, ${[...info.top.keys()].sort().join(", ")}`,
      nodeOrigin(),
      "fe.unknown_property",
    );
  }
  return new Output(state.ref([name]), { known: false });
}

/** `resource.id`, as in Pulumi: the primary identifier; a composite one is its parts joined with `|`. */
function identifier(state: ResourceState): Output<Json> {
  const paths = state.info.primaryPaths;
  if (!paths.length) return new Output(state.ref([]), { known: false });
  const parts: Json[] = [];
  for (const path of paths) {
    if (parts.length) parts.push("|");
    parts.push(new Output(state.ref(path), { known: false }));
  }
  return parts.length === 1 ? parts[0] : Output.concat(...parts);
}

/** The address of a resource (01 § Address). */
export function addressOf(resource: Resource): string {
  refuseHandle(resource, "addressOf()", nodeOrigin);
  return (resource[RESOURCE] as ResourceState).address;
}

/** Base of every resource class (`providers.<ns>.<Type>`). */
export class Resource {
  declare readonly [RESOURCE]: ResourceState;
  // Attributes: any other property name, through the Proxy (typed loosely; see 12 § JS notes).
  [attribute: string]: Json;

  constructor(info: TypeInfo, resourceName: string, args?: Record<string, unknown> | null, opts?: unknown) {
    const state = declare(info, resourceName, args, checkOptions(opts));
    Object.defineProperty(this, RESOURCE, { value: state, enumerable: false });
    return new Proxy(this, ATTRIBUTES);
  }

  toString(): string {
    return `<${(this[RESOURCE] as ResourceState).info.typeName} ${
      (this[RESOURCE] as ResourceState).address
    }>`;
  }
}

function declare(
  info: TypeInfo,
  resourceName: string,
  args: Record<string, unknown> | null | undefined,
  opts: Options,
): ResourceState {
  let origin: Json = nodeOrigin();
  const state = program();
  checkNoToken(resourceName, "a resource name", origin);
  checkNoToken(opts.key, "a key", origin);
  const segment = addressSegment(resourceName, opts.key, origin);
  const parent = parentOf(opts);
  const inherited = inheritedOptions(parent);
  opts = inherit(opts, inherited);
  const prefix = prefixOf(parent);
  const chain = componentsOf(parent);
  if (chain.length) origin = { ...origin, components: chain };
  const address = prefix ? `${prefix}/${segment}` : segment;
  if (address.length > 256) {
    throw new BuldozError(`address '${address}' is longer than 256 characters`, origin, "fe.invalid_name");
  }
  const first = state.resources.get(address) as ResourceState | undefined;
  if (first !== undefined) {
    let hint = "";
    if (first.info.typeName !== info.typeName) {
      const tail = camelToSnake(info.typeName.split(":").pop()!).replaceAll("_", "-");
      hint =
        `; an address does not include the type (unlike a Pulumi URN): name this one e.g. '${resourceName}-${tail}'`;
    }
    throw new BuldozError(
      `address '${address}' is declared twice (first at ${first.origin.file}:${first.origin.line}, ` +
        `${first.info.typeName})${hint}`,
      origin,
      "fe.duplicate_address",
    );
  }

  // undefined and null mean "not set", as in Pulumi: the property is left out.
  if (args !== undefined && args !== null && !isPlainObject(args)) {
    throw new BuldozError(
      `${info.typeName}: args must be an object of properties`,
      origin,
      "fe.invalid_value",
    );
  }
  const given: Record<string, Json> = {};
  for (const [k, v] of Object.entries(args ?? {})) if (v !== undefined && v !== null) given[k] = v;

  let provider = opts.provider;
  if (provider === null) provider = providersOf(parent)[info.ns] ?? defaultProvider(info.ns, origin);
  if (!(provider instanceof Provider) || provider.ns !== info.ns) {
    throw new BuldozError(
      `provider of ${info.typeName} must be a ${info.ns}.Provider`,
      origin,
      "fe.wrong_provider",
    );
  }

  const properties: Record<string, Json> = {};
  let sensitivePaths: Json[][] = [];
  let tags: Json = undefined;
  checkPropertyNames(info, given, origin);
  for (const [prop, raw] of Object.entries(given)) {
    const name = info.top.get(prop) ?? prop; // a registry name otherwise (checked above)
    if (info.isReadOnly([name])) {
      throw new BuldozError(
        `${info.typeName}.${prop} is read-only (assigned by the provider)`,
        origin,
        "fe.read_only",
      );
    }
    if (name === info.tagProperty) {
      tags = raw;
      continue;
    }
    const value = jsonTextAsStructure(info, name, raw);
    const marks: Marks = [];
    properties[name] = convert(info, toIR(value, [name], marks), [name], origin);
    sensitivePaths.push(...marks.map(([path]) => info.markPath(path)));
  }

  if (info.tagProperty) {
    const tagMarks: Marks = [];
    const merged = mergeTags(provider.defaultTags, tags, origin, tagMarks);
    const keys = Object.keys(merged).sort();
    if (keys.length) {
      let tagPaths: Json[][];
      if (info.tagFormat === "list_kv") {
        properties[info.tagProperty] = keys.map((k) => ({ Key: k, Value: merged[k] }));
        tagPaths = tagMarks.map(([p]) => [info.tagProperty, keys.indexOf(p[1]), "Value"]);
      } else {
        properties[info.tagProperty] = Object.fromEntries(keys.map((k) => [k, merged[k]]));
        tagPaths = tagMarks.map(([p]) => [info.tagProperty, p[1]]);
      }
      sensitivePaths.push(...tagPaths.map((p) => info.markPath(p)));
    }
  } else if (tags !== undefined) {
    throw new BuldozError(`${info.typeName} has no tags`, origin, "fe.unknown_property");
  }

  for (const [ptr, meta] of Object.entries(info.meta)) { // 12 § A5: omitted naming property → autoname
    if (meta.autoname && ptr.split("/").length === 2 && !(ptr.slice(1) in properties)) {
      properties[ptr.slice(1)] = autonameValue(resourceName, meta.autoname, origin);
    }
  }

  checkDerivedIdentity(info, properties, origin);
  const autonamed = new Set(Object.entries(info.meta).filter(([, m]) => m.autoname).map(([p]) => p));
  for (const required of info.schema.required ?? []) {
    if (
      !(required in properties) && !autonamed.has(`/${required}`) && !info.addPointers.has(`/${required}`)
    ) {
      const snake = info.names["/" + required];
      throw new BuldozError(
        `${info.typeName}: missing required property '${snake ? jsName(snake) : required}'`,
        origin,
        "fe.missing_required",
      );
    }
  }

  const sorted: Record<string, Json> = {};
  for (const key of Object.keys(properties).sort()) sorted[key] = properties[key];
  const node: Json = {
    address,
    type: info.typeName,
    backend: provider.backendId,
    properties: sorted,
    origin,
  };
  const lifecycle = lifecycleOf(info, opts, origin);
  if (Object.keys(lifecycle).length) node.lifecycle = lifecycle;
  // 12 § B5: a component in dependsOn stands for the resources under it, expanded when synth ends
  checkNotInside(opts.dependsOn, address, "resource", origin);
  const dependsOnComponents = opts.dependsOn.map(componentPrefix).filter((p): p is string => p !== null);
  const aliases = aliasesOf(opts.aliases, resourceName, opts.key, prefix, origin);
  for (const [stack, previous] of inherited.aliasPrefixes) { // the parent component's previous prefixes
    const alias: Json = { address: `${previous}/${segment}`, ...(stack !== null ? { stack } : {}) };
    if (!aliases.some((a) => JSON.stringify(a) === JSON.stringify(alias))) aliases.push(alias);
  }
  aliases.push(...implicitAliases(address, aliases));
  if (aliases.length) node.aliases = aliases;
  if (opts.import !== null) node.adopt = adoptOf(info, opts.import, origin);
  for (const path of opts.additionalSecretOutputs) sensitivePaths.push(info.programPath(path, origin));
  if (sensitivePaths.length) {
    sensitivePaths = minimalPaths(sensitivePaths);
    node.sensitive_paths = sensitivePaths;
  }
  if (opts.sinks && Object.keys(opts.sinks).length) {
    const sinks: Record<string, string> = {};
    for (const k of Object.keys(opts.sinks).sort()) {
      sinks[info.programPath(k, origin).join(".")] = opts.sinks[k];
    }
    node.sinks = sinks;
  }
  const record: ResourceState = {
    name: resourceName,
    key: opts.key,
    address,
    origin,
    info,
    node,
    provider,
    ...(dependsOnComponents.length ? { dependsOnComponents } : {}),
    ref(path: Json[]): Json {
      const names = (current: Json[], key: string): string => info.childName(current, key) ?? key;
      return { $t: "ref", address, path: [...path], _names: names };
    },
  };
  state.resources.set(address, record);
  state.registriesUsed.add(info.ns);
  arm();
  return record;
}

function inherit(opts: Options, inherited: ReturnType<typeof inheritedOptions>): Options {
  if (
    inherited.protect === undefined && inherited.retainOnDelete === undefined && !inherited.dependsOn.length
  ) {
    return opts;
  }
  return {
    ...opts,
    protect: opts.protect ?? inherited.protect,
    retainOnDelete: opts.retainOnDelete ?? inherited.retainOnDelete,
    dependsOn: [...inherited.dependsOn, ...opts.dependsOn],
  };
}

/** `{"$t": "autoname", prefix, suffix_len}` (01, 12 § A5), the prefix sanitized to the naming rules. */
export function autonameValue(name: string, spec: Json, origin: Json): Json {
  const charset = new RegExp(`^(?:${spec.charset})$`, "u");
  const caseRule = spec.case ?? "any";
  const suffixLen = Number(spec.suffix_len ?? 7);
  const ending = isPlainObject(spec.ending) ? [...spec.ending.text].length : 0;
  const text = caseRule === "lower" ? name.toLowerCase() : caseRule === "upper" ? name.toUpperCase() : name;
  const dash = charset.test("-") ? "-" : "";
  let prefix = [...text].map((c) => charset.test(c) ? c : dash).join("");
  if (dash) prefix = prefix.replace(/-{2,}/g, "-");
  const room = Number(spec.max_len) - suffixLen - dash.length - ending;
  prefix = [...prefix].slice(0, Math.max(room, 0)).join("").replace(/^[-_.]+|[-_.]+$/g, "");
  if (!prefix) {
    throw new BuldozError(
      `cannot autoname from '${name}': nothing left after sanitizing to ${spec.charset} (max ${spec.max_len}); ` +
        "set the name explicitly",
      origin,
      "fe.invalid_name",
    );
  }
  return { $t: "autoname", prefix, suffix_len: suffixLen };
}

/** Python's `str()` of a path list: the sort key of `sensitive_paths`, identical in every front-end. */
function pathKey(path: Json[]): string {
  const repr = (p: Json) => {
    if (typeof p === "number") return String(p);
    const s = String(p);
    const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
    const body = s.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll(
      "\t",
      "\\t",
    );
    return quote + (quote === "'" ? body.replaceAll("'", "\\'") : body) + quote;
  };
  return "[" + path.map(repr).join(", ") + "]";
}

export function minimalPaths(paths: Json[][]): Json[][] {
  const unique = [...new Map(paths.map((p) => [JSON.stringify(p), p])).values()]
    .sort((a, b) => a.length - b.length || compare(pathKey(a), pathKey(b)));
  const kept: Json[][] = [];
  for (const path of unique) {
    if (!kept.some((k) => k.every((part, i) => part === path[i]))) kept.push(path);
  }
  return kept.sort((a, b) => compare(pathKey(a), pathKey(b)));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mergeTags(
  defaults: Record<string, Json>,
  given: Json,
  origin: Json,
  marks: Marks,
): Record<string, Json> {
  const tags: Record<string, Json> = { ...(defaults ?? {}) };
  if (isPlainObject(given)) {
    Object.assign(tags, given);
  } else if (Array.isArray(given)) {
    for (const item of given) {
      if (!isPlainObject(item)) {
        throw new BuldozError(
          "tags must be an object or an array of {key, value}",
          origin,
          "fe.invalid_value",
        );
      }
      tags[item.key ?? item.Key] = item.value ?? item.Value;
    }
  } else if (given !== undefined && given !== null) {
    throw new BuldozError("tags must be an object", origin, "fe.invalid_value");
  }
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(tags)) {
    checkNoToken(k, "a tag key", origin);
    if (k.startsWith("buldoz:") || k.startsWith("buldoz-")) {
      throw new BuldozError(
        `tag key '${k}': buldoz: / buldoz- tags are ownership markers managed by the engine (03)`,
        origin,
        "fe.ownership_tag",
      );
    }
    if (v === undefined) continue;
    out[k] = toIR(v, ["Tags", k], marks);
  }
  return out;
}

function lifecycleOf(info: TypeInfo, opts: Options, origin: Json): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (opts.protect) out.protect = true;
  if (opts.retainOnDelete) out.retain_on_delete = true;
  if (opts.ignoreChanges.length) {
    out.ignore_changes = opts.ignoreChanges.map((p) => info.programPath(p, origin));
  }
  if (opts.replaceOnChanges.length) {
    out.replace_on_paths = opts.replaceOnChanges.map((p) => info.programPath(p, origin));
  }
  if (opts.replacementTrigger !== null) {
    const marks: Marks = [];
    out.replace_on = [toIR(opts.replacementTrigger, ["lifecycle", "replace_on"], marks)];
    if (marks.some(([, literal]) => literal)) {
      // lifecycle values have no sensitive_paths: the plaintext would sit unmarked in the IR (15)
      throw new BuldozError(
        "replacementTrigger holds a sensitive value: use a secretRef(...), a resource attribute, or " +
          "nonsensitive(...) of a digest of it",
        origin,
        "fe.sensitive_literal",
      );
    }
  }
  if (opts.deleteBeforeReplace) out.create_before_destroy = false;
  if (opts.dependsOn.length) {
    const addresses: string[] = [];
    for (const dep of opts.dependsOn) {
      if (componentPrefix(dep) !== null) continue; // its resources, when synth ends (expandComponentDependencies)
      if (!(dep instanceof Resource)) {
        throw new BuldozError("dependsOn takes resources and components", origin, "fe.invalid_option");
      }
      addresses.push(addressOf(dep));
    }
    if (addresses.length) out.depends_on = [...new Set(addresses)].sort();
  }
  if (opts.customTimeouts) {
    const ir = timeoutsToIR(opts.customTimeouts);
    if (Object.keys(ir).length) out.timeouts = ir;
  }
  return out;
}

function aliasesOf(
  aliases: (Alias | string)[],
  name: string,
  key: string | undefined,
  prefix: string,
  origin: Json,
): Json[] {
  const out: Json[] = [];
  for (const alias of aliases) {
    if (typeof alias === "string") {
      out.push({ address: alias });
      continue;
    }
    if (!isPlainObject(alias)) {
      throw new BuldozError(
        "aliases take {name, parent, stack, key} objects or address strings",
        origin,
        "fe.invalid_option",
      );
    }
    const aliasPrefix = alias.parent !== undefined && alias.parent !== null ? prefixOf(alias.parent) : prefix;
    const segment = addressSegment(alias.name || name, alias.key ?? key, origin);
    const entry: Json = { address: aliasPrefix ? `${aliasPrefix}/${segment}` : segment };
    if (alias.stack !== undefined && alias.stack !== null) entry.stack = alias.stack;
    out.push(entry);
  }
  return out;
}

/** Aliases from `group(…, {movedFrom})` and the engine's `previous_stacks` (a stack rename, 14). */
function implicitAliases(address: string, explicit: Json[]): Json[] {
  const seen = new Set(explicit.map((a) => JSON.stringify([a.stack ?? null, a.address])));
  const out: Json[] = [];
  const renamed = (hello().previous_stacks ?? []).map((stack: string) => ({ stack, address }));
  for (const alias of [...movedFromAliases(address), ...renamed]) {
    const key = JSON.stringify([alias.stack, alias.address]);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(alias);
    }
  }
  return out;
}

function adoptOf(info: TypeInfo, value: Json, origin: Json): Json {
  const extra: Json = {};
  if (value instanceof Adopt) {
    if (value.ifMissing !== "fail" && value.ifMissing !== "create") {
      throw new BuldozError(
        `adopt(ifMissing: '${value.ifMissing}'): use 'fail' or 'create'`,
        origin,
        "fe.invalid_option",
      );
    }
    if (value.ifMissing !== "fail") extra.if_missing = value.ifMissing;
    if (value.takeover) extra.takeover = true;
    value = value.identifier;
  }
  let identifier: Json;
  if (isPlainObject(value)) {
    identifier = Object.fromEntries(Object.entries(value).map(([k, v]) => [info.top.get(k) ?? k, v]));
  } else if (info.primary.length === 1) {
    identifier = { [info.primary[0]]: value };
  } else {
    throw new BuldozError(
      `${info.typeName} has a composite identifier ${JSON.stringify(info.primary)}: pass import as an object`,
      origin,
      "fe.invalid_option",
    );
  }
  checkNoToken(identifier, "import", origin);
  return { identifier, ...extra };
}

// ============================================================================ the providers namespace

/** A resource class of one registry type, built on first use. */
export type ResourceClass = new (
  name: string,
  args?: Record<string, unknown> | null,
  opts?: unknown,
) => Resource;
export type ProviderClass = new (name: string, config?: Record<string, unknown>) => Provider;
// deno-lint-ignore no-explicit-any
export type Namespace = { Provider: ProviderClass; [member: string]: any };

const classes = new Map<string, ResourceClass>();

function resourceClass(ns: string, typeName: string): ResourceClass {
  let cls = classes.get(typeName);
  if (cls === undefined) {
    let info: TypeInfo | null = null;
    const load = () => info ??= new TypeInfo(typeName, bundle(ns).entry(typeName));
    cls = class extends Resource {
      constructor(name: string, args?: Record<string, unknown> | null, opts?: unknown) {
        super(load(), name, args, opts);
      }
    };
    Object.defineProperty(cls, "name", { value: bindingOf(typeName)[1] });
    classes.set(typeName, cls);
  }
  return cls;
}

/**
 * `ns:Name` → `<ns>.Name`; CloudFormation-style `ns:Org::Service::Name` →
 * `<ns>.<service>.Name`, the service lowercased (`aws.s3.Bucket`,
 * `aws.lambda.Function`: no keyword suffix in JavaScript).
 */
export function bindingOf(typeName: string): [string | null, string] {
  const rest = typeName.slice(typeName.indexOf(":") + 1).split("@")[0];
  const parts = rest.split("::");
  if (parts.length >= 3) return [parts[parts.length - 2].toLowerCase(), parts[parts.length - 1]];
  return [null, rest.split(/[:/]/).pop()!];
}

function namespace(ns: string): Namespace {
  const loaded = bundle(ns);
  const top: Record<string, Json> = {};
  const services = new Map<string, Map<string, string>>();
  for (const typeName of Object.keys(loaded.index)) {
    if (isFunctionRef(typeName)) continue; // `<ns>::<name>`: a function (20), the `fn` member
    const [service, cls] = bindingOf(typeName);
    if (service === null) top[cls] = typeName;
    else {
      if (!services.has(service)) services.set(service, new Map());
      services.get(service)!.set(cls, typeName);
    }
  }
  const ProviderOfNs = class extends Provider {
    constructor(name: string, config: Record<string, unknown> = {}) {
      super(ns, name, config as Record<string, Json>);
    }
  };
  const serviceProxies = new Map<string, Json>();
  let fns: Json = null;
  return new Proxy({} as Namespace, {
    get(_, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "Provider") return ProviderOfNs;
      if (prop in top) return resourceClass(ns, top[prop]);
      if (prop === "fn" && !services.has("fn")) return fns ??= functionsOf(ns, loaded); // 20
      const members = services.get(prop);
      if (members === undefined) {
        throw new BuldozError(
          `providers.${ns} has no member '${prop}'${
            didYouMean(prop, [...services.keys(), ...Object.keys(top)])
          }`,
          nodeOrigin(),
          "fe.unknown_property",
        );
      }
      let sub = serviceProxies.get(prop);
      if (sub === undefined) {
        sub = new Proxy({}, {
          get(_, cls) {
            if (typeof cls === "symbol" || cls === "then") return undefined;
            const typeName = members.get(cls) ??
              [...members].find(([n]) => n.toLowerCase() === cls.toLowerCase())?.[1];
            if (typeName === undefined) {
              throw new BuldozError(
                `providers.${ns}.${prop} has no class '${cls}'${didYouMean(cls, members.keys())}`,
                nodeOrigin(),
                "fe.unknown_property",
              );
            }
            return resourceClass(ns, typeName);
          },
        });
        serviceProxies.set(prop, sub);
      }
      return sub;
    },
  });
}

const namespaces = new Map<string, Namespace>();

/**
 * The type of `providers`. Loose by itself (any namespace, members `any`);
 * the generated `.d.ts` stubs (`bdz sdk stubs`) augment it per registry
 * (`declare module "@buldoz-dev/buldoz" { interface ProviderRegistry … }`),
 * which types `providers.<ns>` fully for editors and `deno check`.
 */
export interface ProviderRegistry {
  readonly [ns: string]: Namespace;
}

/** `providers.fake.Tagged`, `providers.aws.s3.Bucket`: one namespace per registry of this synth. */
// deno-lint-ignore no-explicit-any
export const providers: ProviderRegistry = new Proxy({} as any, {
  get(_, ns) {
    if (typeof ns === "symbol" || ns === "then") return undefined;
    let found = namespaces.get(ns);
    if (found === undefined) namespaces.set(ns, found = namespace(ns));
    return found;
  },
});

/** End of synth (ir.ts): required lists with an `add…` method (12 § A9). */
export function checkResources(): void {
  for (const state of program().resources.values() as Iterable<ResourceState>) {
    if (state.info.deferredRequired.length) checkDeferredRequired(state);
  }
}

export function resetResources(): void {
  classes.clear();
  namespaces.clear();
}
