/**
 * Buldoz: the TypeScript/JavaScript front-end (docs/specs/m0/12-frontend.md
 * in buldoz-dev/buldoz). A program imports this module and declares
 * resources; the synth runtime (`@buldoz-dev/buldoz/synth`) emits the IR
 * when it returns.
 *
 * ```ts
 * import * as b from "@buldoz-dev/buldoz";
 * const { fake } = b.providers;
 *
 * const stage = new b.Config().require("stage");
 * const queue = new fake.Tagged("orders", { name: `${stage}-orders` }, { protect: stage === "prod" });
 * b.export("orders_arn", queue.arn);
 * ```
 *
 * Pulumi's TypeScript surface where it applies (12 § B): `Output`,
 * `interpolate`, `concat`, `all`, `secret`, `Config`, `ComponentResource`,
 * `StackReference`, resource options in camelCase; resources live in
 * `providers.<ns>`, built from the registry bundles (no generated classes);
 * functions in `b.fn` (the engine's built-ins) and `providers.<ns>.fn` (20).
 */
import "./apply.ts"; // registers Output.apply

export { addressOf, Provider, providers, Resource } from "./resource.ts";
export type { Namespace, ProviderClass, ProviderRegistry, ResourceClass } from "./resource.ts";
export type { PropertyHandle } from "./compound.ts";
export { ComponentResource, defaultProvider, group } from "./components.ts";
export type { GroupOptions } from "./components.ts";
export { Adopt, adopt, Stack } from "./options.ts";
export type { Alias, CustomTimeouts, ResourceOptions } from "./options.ts";
export { Config, ConfigMissingError, getProject, getStack } from "./config.ts";
export { StackReference } from "./stackref.ts";
export type { StackReferenceOutputDetails } from "./stackref.ts";
export { dataSource, exportValue, exportValue as export, inventory, lookup, movedOut } from "./api.ts";
export {
  all,
  cel,
  concat,
  interpolate,
  jsonStringify,
  nonsensitive,
  Output,
  output,
  secret,
  secretRef,
  unsecret,
} from "./output.ts";
export type { Input } from "./output.ts";
export { BuldozError, UnknownAtSynth } from "./errors.ts";
export { fn } from "./functions.ts";
export type { BuiltinFunctions } from "./functions.ts";
