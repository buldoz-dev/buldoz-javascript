/**
 * Components (12 § B5): `ComponentResource` and the `group()` sugar.
 *
 * A component contributes one address segment (its name) to its children
 * and has no IR node of its own; its type is kept in each child's
 * `origin.components`. As in Pulumi, a component's options reach its
 * children, recursively, unless a child sets its own: `providers`/`provider`,
 * `protect`, `retainOnDelete`, `dependsOn` (added), `aliases` (every child
 * gets the matching alias). Options that only make sense on a node are
 * refused on a component.
 */
import { BuldozError } from "./errors.ts";
import { nodeOrigin } from "./origin.ts";
import { type Alias, checkOptions, type Options, Stack } from "./options.ts";
import { isPlainObject } from "./output.ts";
import { addressSegment, checkNoToken, Provider, Resource } from "./resource.ts";
import { type Json, program } from "./state.ts";

const COMPONENT = Symbol.for("buldoz.component");

const NODE_ONLY: [keyof Options, string][] = [
  ["ignoreChanges", "ignoreChanges"],
  ["replaceOnChanges", "replaceOnChanges"],
  ["replacementTrigger", "replacementTrigger"],
  ["deleteBeforeReplace", "deleteBeforeReplace"],
  ["customTimeouts", "customTimeouts"],
  ["import", "import"],
  ["additionalSecretOutputs", "additionalSecretOutputs"],
  ["sinks", "sinks"],
];

interface ComponentState {
  type: string;
  name: string;
  origin: Json;
  parent: Json;
  addressPrefix: string;
  providers: Record<string, Provider>;
  protect: boolean | undefined;
  retainOnDelete: boolean | undefined;
  dependsOn: Json[];
  aliasPrefixes: [string | null, string][];
  movedFrom: Stack | null;
}

function stateOf(value: Json): ComponentState | null {
  return value !== null && typeof value === "object" && COMPONENT in value ? value[COMPONENT] : null;
}

/** A group of resources with a type and a name, as in Pulumi. */
export class ComponentResource {
  declare readonly [COMPONENT]: ComponentState;

  constructor(type: string, name: string, _args: unknown = {}, opts: unknown = {}, remote = false) {
    const origin = nodeOrigin();
    if (remote) {
      throw new BuldozError("remote components are not supported (12 § B9)", origin, "fe.unsupported");
    }
    if (typeof type !== "string" || !type) {
      throw new BuldozError(
        "ComponentResource needs a type string, e.g. 'acme:index:Network'",
        origin,
        "fe.invalid_option",
      );
    }
    const options = checkOptions(opts);
    Object.defineProperty(this, COMPONENT, {
      value: declareComponent(type, name, options.key, options, origin, null),
      enumerable: false,
    });
  }

  /** Accepted for Pulumi compatibility; components have no outputs of their own. */
  registerOutputs(_outputs?: Record<string, unknown>): void {}

  get addressPrefix(): string {
    return this[COMPONENT].addressPrefix;
  }

  toString(): string {
    return `<component ${this[COMPONENT].type} ${this[COMPONENT].addressPrefix}>`;
  }
}

function declareComponent(
  type: string,
  name: string,
  key: string | undefined,
  opts: Options,
  origin: Json,
  movedFrom: Stack | null,
): ComponentState {
  checkNoToken(name, "a component name", origin);
  checkNoToken(key, "a component key", origin);
  const segment = addressSegment(name, key, origin);
  for (const [option, label] of NODE_ONLY) {
    const value = opts[option];
    if (
      !(value === undefined || value === null || value === false || (Array.isArray(value) && !value.length))
    ) {
      throw new BuldozError(
        `opts.${label} has no effect on a component (it has no node of its own): set it on the resources inside`,
        origin,
        "fe.invalid_option",
      );
    }
  }
  const parent = opts.parent ?? currentGroup();
  const prefix = prefixOf(parent);
  const inherited = inheritedOptions(parent);
  for (const dep of opts.dependsOn) {
    if (!(dep instanceof Resource)) {
      throw new BuldozError("dependsOn takes resources", origin, "fe.invalid_option");
    }
  }
  const addressPrefix = prefix ? `${prefix}/${segment}` : segment;
  const state: ComponentState = {
    type,
    name,
    origin,
    parent,
    addressPrefix,
    providers: { ...providersOf(parent), ...providersOption(opts, origin) },
    protect: opts.protect ?? inherited.protect,
    retainOnDelete: opts.retainOnDelete ?? inherited.retainOnDelete,
    dependsOn: [...inherited.dependsOn, ...opts.dependsOn],
    aliasPrefixes: [],
    movedFrom,
  };
  state.aliasPrefixes = aliasPrefixes(addressPrefix, name, key, segment, opts.aliases, parent, origin);
  const components = program().components;
  const first = components.get(addressPrefix);
  if (first !== undefined) {
    throw new BuldozError(
      `component '${addressPrefix}' is declared twice (first at ${first.origin.file}:${first.origin.line})`,
      origin,
      "fe.duplicate_component",
    );
  }
  components.set(addressPrefix, state);
  return state;
}

export function inheritedOptions(parent: Json): {
  protect: boolean | undefined;
  retainOnDelete: boolean | undefined;
  dependsOn: Json[];
  aliasPrefixes: [string | null, string][];
} {
  const state = stateOf(parent);
  if (state === null) {
    return { protect: undefined, retainOnDelete: undefined, dependsOn: [], aliasPrefixes: [] };
  }
  return {
    protect: state.protect,
    retainOnDelete: state.retainOnDelete,
    dependsOn: [...state.dependsOn],
    aliasPrefixes: [...state.aliasPrefixes],
  };
}

function aliasPrefixes(
  addressPrefix: string,
  name: string,
  key: string | undefined,
  segment: string,
  aliases: (Alias | string)[],
  parent: Json,
  origin: Json,
): [string | null, string][] {
  const prefix = prefixOf(parent);
  const out: [string | null, string][] = [];
  for (const [stack, previous] of inheritedOptions(parent).aliasPrefixes) {
    out.push([stack, `${previous}/${segment}`]);
  }
  for (const alias of aliases) {
    if (typeof alias === "string") {
      out.push([null, alias.replace(/^\/+|\/+$/g, "")]);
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
    const old = addressSegment(alias.name || name, alias.key ?? key, origin);
    out.push([alias.stack ?? null, aliasPrefix ? `${aliasPrefix}/${old}` : old]);
  }
  const seen = new Set([JSON.stringify([null, addressPrefix])]);
  return out.filter((entry) => {
    const k = JSON.stringify(entry);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export interface GroupOptions {
  key?: string;
  opts?: Record<string, unknown>;
  movedFrom?: Stack;
}

/**
 * `group("network", () => { … })`: resources declared inside get the prefix
 * `network/` (an anonymous component, 12 § B5). `{movedFrom: new
 * Stack("legacy", "net")}`: every resource inside gets an alias to the same
 * address in stack `legacy` with this group's prefix replaced by `net` (14).
 * The function runs synchronously; its result is returned.
 */
export function group<T>(name: string, options: GroupOptions | (() => T), fn?: () => T): T {
  const origin = nodeOrigin();
  if (typeof options === "function") [options, fn] = [{}, options];
  if (typeof fn !== "function") {
    throw new BuldozError("group(name, [options], fn) needs a function", origin, "fe.invalid_option");
  }
  const { key, opts, movedFrom } = options ?? {};
  if (movedFrom !== undefined && !(movedFrom instanceof Stack)) {
    throw new BuldozError("group({movedFrom}) takes new Stack(name, prefix)", origin, "fe.invalid_option");
  }
  const checked = checkOptions(opts);
  const scope = {
    [COMPONENT]: declareComponent("buldoz:index:Group", name, key, checked, origin, movedFrom ?? null),
  };
  const stack = program().componentStack;
  stack.push(scope);
  try {
    const result = fn();
    if (result && typeof (result as Json).then === "function") {
      throw new BuldozError("group(): the function must be synchronous", origin, "fe.unsupported");
    }
    return result;
  } finally {
    stack.pop();
  }
}

/** Aliases of `address` from the enclosing `group({movedFrom})` scopes, innermost first. */
export function movedFromAliases(address: string): { stack: string; address: string }[] {
  const out = [];
  for (const scope of [...program().componentStack].reverse()) {
    const state = stateOf(scope)!;
    const source = state.movedFrom;
    const prefix = state.addressPrefix;
    if (source === null || !address.startsWith(prefix + "/")) continue;
    const rest = address.slice(prefix.length + 1);
    const base = source.prefix.replace(/^\/+|\/+$/g, "");
    out.push({ stack: source.name, address: source.prefix ? `${base}/${rest}` : rest });
  }
  return out;
}

function currentGroup(): Json {
  const stack = program().componentStack;
  return stack.length ? stack[stack.length - 1] : null;
}

export function parentOf(opts: Options): Json {
  return opts.parent ?? currentGroup();
}

export function prefixOf(parent: Json): string {
  return stateOf(parent)?.addressPrefix ?? "";
}

export function providersOf(parent: Json): Record<string, Provider> {
  return { ...(stateOf(parent)?.providers ?? {}) };
}

/** Component chain of a parent, outermost first, for `origin.components`. */
export function componentsOf(parent: Json): { type: string; name: string }[] {
  const chain = [];
  for (let state = stateOf(parent); state !== null; state = stateOf(state.parent)) {
    chain.push({ type: state.type, name: state.name });
  }
  return chain.reverse();
}

function providersOption(opts: Options, origin: Json): Record<string, Provider> {
  const out: Record<string, Provider> = {};
  const given = opts.providers;
  const items: Json[] = given === null ? [] : Array.isArray(given) ? [...given] : Object.values(given);
  if (opts.provider !== null) items.push(opts.provider);
  for (const provider of items) {
    if (!(provider instanceof Provider)) {
      throw new BuldozError("providers takes Provider instances", origin, "fe.invalid_option");
    }
    out[provider.ns] = provider;
  }
  return out;
}
