/**
 * Compound properties (12 § A9, § C2): the generated `setX` / `addX`
 * methods of resources and the handles they return.
 *
 * The registry entry's `methods` (JSON Pointer → stem) says which methods a
 * type has (`TypeInfo.methods`); the resource Proxy serves them, so a
 * resource that calls none pays nothing. Each call converts and checks its
 * value like the same constructor argument and writes it into the
 * resource's one IR node: the IR is emitted when the program ends.
 */
import { BuldozError } from "./errors.ts";
import { nodeOrigin } from "./origin.ts";
import { isPlainObject, type Marks, Output, toIR } from "./output.ts";
import { didYouMean } from "./registry.ts";
import { type Json, program } from "./state.ts";
import { convert, minimalPaths, type ResourceState } from "./resource.ts";

interface Handle {
  state: ResourceState;
  path: Json[];
}

const handles = new WeakMap<object, Handle>();

/** The handle behind `value`, if it is one. */
export function handleOf(value: unknown): Handle | undefined {
  return typeof value === "object" && value !== null ? handles.get(value) : undefined;
}

/** `b.versioning`: the parent's address and the program's path. */
function describe(handle: Handle): string {
  return `${handle.state.address}.${handle.state.info.display(handle.path)}`;
}

/** `fe.not_a_resource` for a handle given where a resource is expected. */
export function refuseHandle(value: unknown, what: string, origin: () => Json): void {
  const handle = handleOf(value);
  if (handle !== undefined) { // the origin is captured on the error path only (a stack walk)
    throw new BuldozError(
      `${what}: ${describe(handle)} is a property handle, not a resource (it has no address); ` +
        `use ${handle.state.address} itself (12 § A9)`,
      origin(),
      "fe.not_a_resource",
    );
  }
}

/**
 * What a generated `set…`/`add…` method returns (12 § A9): an `Output` on the
 * parent's property path, not a resource. A name for the generated `.d.ts`
 * stubs (`bdz sdk stubs`) and typed programs.
 */
export type PropertyHandle = Output<Json>;

/** A handle on the parent's property at `path`: an Output whose names are checked against the schema. */
function makeHandle(state: ResourceState, path: Json[]): Output<Json> {
  const info = state.info;
  const handle: Handle = { state, path };
  const names = (current: Json[], key: string): string => {
    const name = info.childName(current, key) ??
      (key in (info.schemaAt(current).properties ?? {}) ? key : null);
    if (name !== null) return name;
    const schema = info.schemaAt(current);
    if (current.length === path.length && ["address", "id", "urn"].includes(key)) {
      throw new BuldozError(
        `${describe(handle)} is a property handle, not a resource: it has no ${key}; use the resource ` +
          `(${state.address}) itself (12 § A9)`,
        nodeOrigin(),
        "fe.not_a_resource",
      );
    }
    if (schema.properties) {
      throw new BuldozError(
        `${info.typeName}: ${state.address}.${info.display(current)} has no '${key}'` +
          didYouMean(key, info.childCandidates(current)),
        nodeOrigin(),
        "fe.unknown_property",
      );
    }
    return key;
  };
  const out = new Output<Json>({ $t: "ref", address: state.address, path: [...path], _names: names }, {
    known: false,
  });
  handles.set(out, handle);
  return out;
}

// ---------------------------------------------------------------------------- methods

/** The method `prop` of a resource (`setEncryption`, `addLifecycleRule`), or undefined. */
export function method(
  state: ResourceState,
  prop: string,
): ((...args: unknown[]) => Output<Json>) | undefined {
  const found = state.info.methods.get(prop);
  if (found === undefined) return undefined;
  const [kind, path] = found;
  return kind === "set"
    ? (value?: unknown) => set(state, prop, path, value)
    : (item?: unknown) => add(state, prop, path, item);
}

function objectValue(state: ResourceState, name: string, value: unknown, origin: Json): Record<string, Json> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw new BuldozError(
      `${state.info.typeName}.${name}() takes an object of fields`,
      origin,
      "fe.invalid_value",
    );
  }
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

function filledBy(state: ResourceState): Map<string, string> {
  return state.filled ??= new Map();
}

function where(name: string, origin: Json): string {
  return `${name}() at ${origin.file}:${origin.line}`;
}

function set(state: ResourceState, name: string, path: string[], given: unknown): Output<Json> {
  const origin = nodeOrigin();
  const info = state.info;
  const prop = path[0];
  const properties = state.node.properties;
  if (prop in properties) {
    const by = state.filled?.get(prop) ?? "the constructor";
    throw new BuldozError(
      `${state.address}.${name}(): ${
        info.display([prop])
      } is already set (by ${by}); a compound property is ` +
        "set once: pass every field in one call (12 § A9)",
      origin,
      "fe.already_set",
    );
  }
  const value = objectValue(state, name, given, origin);
  checkNotRead(state, [prop], name, origin);
  const marks: Marks = [];
  properties[prop] = convert(info, toIR(value, [prop], marks), [prop], origin);
  filledBy(state).set(prop, where(name, origin));
  commit(state, marks);
  return makeHandle(state, [prop]);
}

function add(state: ResourceState, name: string, path: string[], item: unknown): Output<Json> {
  const origin = nodeOrigin();
  const info = state.info;
  const itemSchema = info.schemaAt([...path, 0]);
  let value: Json;
  if (itemSchema.type === "object" || "properties" in itemSchema) {
    value = objectValue(state, name, item, origin);
  } else {
    if (item === undefined || item === null) {
      throw new BuldozError(
        `${info.typeName}.${name}() takes the item itself (a list of ${itemSchema.type ?? "values"})`,
        origin,
        "fe.invalid_value",
      );
    }
    value = item;
  }
  const properties = state.node.properties;
  let container: Record<string, Json> = properties;
  if (path.length === 2) {
    let parent = properties[path[0]];
    if (parent === undefined) {
      checkCreatable(state, name, path, origin);
      checkNotRead(state, [path[0]], name, origin);
      parent = properties[path[0]] = {};
      filledBy(state).set(path[0], where(name, origin));
    } else if (!isPlainObject(parent) || "$t" in parent) {
      throw givenWhole(state, name, path.slice(0, 1), origin);
    }
    container = parent;
  }
  const last = path[path.length - 1];
  let items = container[last];
  if (items === undefined) items = container[last] = [];
  else if (!Array.isArray(items)) throw givenWhole(state, name, path, origin);
  const index = items.length;
  checkNotRead(state, [...path, index], name, origin);
  const marks: Marks = [];
  items.push(convert(info, toIR(value, [...path, index], marks), [...path, index], origin));
  if (!filledBy(state).has(path[0])) filledBy(state).set(path[0], where(name, origin));
  commit(state, marks);
  return makeHandle(state, [...path, index]);
}

function givenWhole(state: ResourceState, name: string, path: Json[], origin: Json): BuldozError {
  return new BuldozError(
    `${state.address}.${name}(): ${
      state.info.display(path)
    } was given whole as a value known only at apply; ` +
      "items cannot be added to it (12 § A9)",
    origin,
    "fe.already_set",
  );
}

/** `add…` creating the object that holds the list: its other required keys are missing. */
function checkCreatable(state: ResourceState, name: string, path: string[], origin: Json): void {
  const info = state.info;
  const missing = (info.schemaAt([path[0]]).required ?? []).filter((r: string) =>
    r !== path[1] && !info.addPointers.has(`/${path[0]}/${r}`)
  );
  if (!missing.length) return;
  const setter = [...info.methods].find(([, [k, p]]) => k === "set" && p[0] === path[0])?.[0];
  const how = setter ? `call ${setter}(…) first` : `give ${info.display([path[0]])} to the constructor`;
  throw new BuldozError(
    `${state.address}.${name}(): ${info.display([path[0]])} needs ` +
      `${
        missing.map((r: string) => `'${info.display([path[0], r]).split(".").pop()}'`).join(", ")
      }: ${how} (12 § A9)`,
    origin,
    "fe.missing_required",
  );
}

function commit(state: ResourceState, marks: Marks): void {
  const node = state.node;
  const sorted: Record<string, Json> = {};
  for (const key of Object.keys(node.properties).sort()) sorted[key] = node.properties[key];
  node.properties = sorted;
  if (marks.length) {
    node.sensitive_paths = minimalPaths([
      ...(node.sensitive_paths ?? []),
      ...marks.map(([p]) => state.info.markPath(p)),
    ]);
  }
}

function checkNotRead(state: ResourceState, changed: Json[], name: string, origin: Json): void {
  const reads = program().reads.get(state.address);
  if (!reads) return;
  for (const read of reads) {
    const n = Math.min(read.length, changed.length);
    if (read.slice(0, n).every((part, i) => part === changed[i])) {
      throw new BuldozError(
        `${state.address}.${name}(): ${
          state.info.display(read)
        } was already read by an apply() (or asked of ` +
          "the engine); changing it now would leave that function's result stale. Configure the resource " +
          "before reading it (12 § A9)",
        origin,
        "fe.changed_after_read",
      );
    }
  }
}

// ---------------------------------------------------------------------------- end of synth

/** A required list that has an `add…` method may be filled after its object; checked when synth ends. */
export function checkDeferredRequired(state: ResourceState): void {
  const info = state.info;
  for (const [parent, name] of info.deferredRequired) {
    let value: Json = state.node.properties;
    if (parent.length) {
      value = value[parent[0]];
      if (!isPlainObject(value) || "$t" in value) continue;
    }
    if (!(name in value)) {
      const adder = [...info.methods].find(([, [k, p]]) =>
        k === "add" && p.length === parent.length + 1 && p[p.length - 1] === name &&
        p[0] === (parent[0] ?? name)
      )?.[0];
      throw new BuldozError(
        `${info.typeName} ${state.address}: missing required '${
          info.display([...parent, name]).split(".").pop()
        }'` +
          (parent.length ? ` in ${info.display(parent)}` : "") +
          (adder ? `: add at least one item with ${adder}(…)` : ""),
        state.origin,
        "fe.missing_required",
      );
    }
  }
}
