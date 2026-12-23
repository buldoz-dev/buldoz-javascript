/**
 * A project provider for the worker host's tests (provider_test.ts): what `Probe.create` does is its
 * `action`; `Item` is an observable `tags`-ownership type over the worker's memory.
 */
import * as project from "@buldoz-dev/buldoz/provider";

export class Probe extends project.Resource {
  static override schemaVersion = 2;
  static override fields = {
    action: project.input("string"),
    target: project.input("string", { required: false }),
    password: project.input("string", { required: false, sensitive: true }),
    probe_id: project.output("string", { identifier: true }),
    token: project.output("string"),
  };

  async create(desired: project.Values, ctx: project.Context): Promise<project.Values> {
    switch (desired.action) {
      case "run":
        new Deno.Command("true").outputSync();
        break;
      case "net":
        await fetch(desired.target);
        break;
      case "write":
        Deno.writeTextFileSync(desired.target, "x");
        break;
      case "read":
        Deno.readTextFileSync(desired.target);
        break;
      case "env":
        return { probe_id: "p-env", token: String(Deno.env.get(desired.target)) };
      case "throttled":
        throw new project.Throttled("slow down", { code: "TooFast", retryAfter: 3 });
      case "boom":
        throw new RangeError(`boom ${desired.password ?? ""}`);
      case "secret":
        return { probe_id: "p-secret", token: new project.Secret("tok-123456") };
      case "print":
        console.log(`printing ${desired.target} and ${desired.password}`);
        ctx.log.info(`logging ${desired.password}`);
        break;
      case "chatty": { // target "<label>:<ms>": a line, a wait, two more (action tags: concurrent applies)
        const [label, ms] = String(desired.target).split(":");
        console.log(`${label} first`);
        await new Promise((resolve) => setTimeout(resolve, Number(ms)));
        console.log(`${label} second\n${label} third`);
        ctx.log.info(`${label} logged`);
        if (label === "fail") throw new project.Invalid(`${label} refused`);
        break;
      }
      case "context":
        return {
          probe_id: "p-context",
          token: JSON.stringify({
            phase: ctx.phase,
            config: ctx.config,
            deadline: ctx.deadline?.toISOString() ?? null,
            kind: ctx.kind,
            type: ctx.type,
            tmp: ctx.tmp,
          }),
        };
    }
    Deno.writeTextFileSync(`${ctx.tmp}/scratch`, String(desired.action)); // the worker's temp dir: writable
    return { probe_id: `p-${desired.action}` };
  }

  upgrade(state: project.Values, fromVersion: number): project.Values {
    return { ...state, upgraded_from: fromVersion };
  }
}

const ITEMS = new Map<string, project.Values>();

/** Observable, tags ownership: its objects live in the worker's memory. */
export class Item extends project.Resource {
  static override ownership = "tags" as const;
  static override fields = {
    name: project.input("string"),
    labels: project.input("object", { required: false, tags: true }),
    item_id: project.output("string", { identifier: true }),
  };

  create(desired: project.Values): project.Values {
    const id = `i-${ITEMS.size + 1}`;
    ITEMS.set(id, { ...desired, item_id: id });
    return { item_id: id };
  }

  read(identifier: project.Values): project.Values | null {
    return ITEMS.get(identifier.item_id) ?? null;
  }

  async *list(): AsyncGenerator<project.Values> {
    for (const item of ITEMS.values()) yield item;
  }

  update(identifier: project.Values, desired: project.Values): null {
    ITEMS.set(identifier.item_id, { ...desired, item_id: identifier.item_id });
    return null;
  }

  delete(identifier: project.Values): void {
    ITEMS.delete(identifier.item_id);
  }
}

/** Not exported classes and other exports are not types. */
class Hidden extends project.Resource {}
export const helper = () => Hidden;
