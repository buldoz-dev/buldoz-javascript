/**
 * Registry bundles inside synth (11 § Build output) and the facts about a
 * type the front-end needs (12 § B2). The engine opens and verifies each
 * bundle and names it in `hello.registries` (`{ns: {root, path}}`); entries
 * are read lazily, one per type used.
 *
 * Property names: the bundle's `names` map JSON pointers to the program
 * spelling of the Python front-end (snake_case, a keyword or reserved name
 * with a trailing `_`). This front-end spells them in camelCase, as Pulumi's
 * TypeScript SDKs do: `queue_name` → `queueName`, `key_` → `key`
 * (`jsName`). Registry names (`QueueName`) are accepted too.
 */
import { BuldozError } from "./errors.ts";
import { hello, type Json } from "./state.ts";

export class Bundle {
  readonly index: Record<string, string>;
  readonly entries = new Map<string, Json>();
  #manifest: Json = null;

  constructor(readonly ns: string, readonly root: string, readonly path: string) {
    this.index = JSON.parse(Deno.readTextFileSync(`${path}/index.json`));
  }

  get manifest(): Json {
    return this.#manifest ??= JSON.parse(Deno.readTextFileSync(`${this.path}/manifest.json`));
  }

  /** A function's entry (`functions/<hex>.json`, 20), read once. */
  functionEntry(ref: string): Json {
    let cached = this.entries.get(ref);
    if (cached === undefined) {
      const hash = this.index[ref].split(":", 2)[1];
      cached = JSON.parse(Deno.readTextFileSync(`${this.path}/functions/${hash}.json`));
      this.entries.set(ref, cached);
    }
    return cached;
  }

  entry(typeName: string): Json {
    let cached = this.entries.get(typeName);
    if (cached === undefined) {
      const hash = this.index[typeName].split(":", 2)[1];
      cached = JSON.parse(Deno.readTextFileSync(`${this.path}/types/${hash}.json`));
      this.entries.set(typeName, cached);
    }
    return cached;
  }
}

const bundles = new Map<string, Bundle>();

export function bundle(ns: string): Bundle {
  const registries = hello().registries ?? {};
  const spec = registries[ns];
  if (!spec?.path) {
    throw new BuldozError(
      `no registry bundle for namespace '${ns}' in this synth (hello.registries); is it declared in buldoz.toml ` +
        `[registries]? known: ${Object.keys(registries).sort().join(", ")}`,
      null,
      "fe.no_registry",
    );
  }
  const key = `${ns}\0${spec.path}`;
  let opened = bundles.get(key);
  if (opened === undefined) bundles.set(key, opened = new Bundle(ns, spec.root ?? "", spec.path));
  return opened;
}

/**
 * Is `ns` a project provider's namespace? The engine marks its hello entry
 * (`"project": true`, engine spec 19 § Types and the registry): the program
 * needs no provider declaration, the backend is `{kind: ns, config: {}}`.
 */
export function isProjectNamespace(ns: string): boolean {
  return Boolean(hello().registries?.[ns]?.project);
}

export function resetBundles(): void {
  bundles.clear();
}

/** `queue_name` → `queueName`; the Python binding's trailing `_` (`key_`, `lambda_`) is dropped. */
export function jsName(snake: string): string {
  const base = snake.endsWith("_") && snake.length > 1 ? snake.slice(0, -1) : snake;
  return base.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** `VpcId` → `vpc_id`, `ARN` → `arn` (CloudFormation-style names, as the Python front-end reads them). */
export function snakeOf(name: string): string {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** `bucketName` → `bucket_name`. */
export function camelToSnake(name: string): string {
  return snakeOf(name).replace(/[^a-z0-9_]/g, "_");
}

// ---------------------------------------------------------------------------- hints

function similarity(a: string, b: string): number {
  // difflib-like ratio over the longest common subsequence
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return (2 * dp[m][n]) / (m + n);
}

export function closest(word: string, candidates: Iterable<string>, naming?: string | null): string | null {
  const pool = [...new Set(candidates)].sort();
  if (!pool.length) return null;
  if (word === "name" && naming && pool.includes(naming)) return naming;
  const folded = pool.find((c) => c.toLowerCase() === word.toLowerCase() && c !== word);
  if (folded) return folded;
  let best: string | null = null;
  let score = 0.6;
  for (const c of pool) {
    const s = similarity(word, c);
    if (s >= score && (best === null || s > score)) [best, score] = [c, s];
  }
  return best;
}

export function didYouMean(word: string, candidates: Iterable<string>, naming?: string | null): string {
  const match = closest(word, candidates, naming);
  return match ? `; did you mean '${match}'?` : "";
}

// ---------------------------------------------------------------------------- type facts

export function pointer(path: Json[]): string {
  return path.map((p) => "/" + (typeof p === "number" ? "*" : String(p))).join("");
}

export class TypeInfo {
  readonly ns: string;
  readonly schema: Json;
  readonly names: Record<string, string>; // pointer -> Python snake name
  readonly readOnly: Set<string>;
  readonly meta: Record<string, Json>;
  readonly tagProperty: string | null;
  readonly tagFormat: string | null;
  readonly primaryPaths: string[][];
  readonly primary: string[];
  readonly top: Map<string, string> = new Map(); // js name -> registry name
  readonly aliases: Map<string, string> = new Map(); // Pulumi-classic name -> registry name
  naming: string | null = null; // js name of the naming property
  // 12 § A9: generated set/add methods, js name (`setEncryption`) -> [kind, registry path, Python name]
  readonly methods: Map<string, ["set" | "add", string[], string]> = new Map();
  readonly addPointers: Set<string> = new Set();
  readonly deferredRequired: [string[], string][] = []; // (parent path, required add list)

  constructor(readonly typeName: string, readonly entry: Json) {
    this.ns = typeName.split(":", 1)[0];
    this.schema = entry.schema ?? {};
    this.names = entry.names ?? {};
    this.readOnly = new Set((entry.read_only ?? []).map((p: string[]) => JSON.stringify(p)));
    this.meta = entry.properties ?? {};
    const ownership = entry.ownership ?? {};
    this.tagProperty = ownership.tag_property ? ownership.tag_property[0] : null;
    this.tagFormat = ownership.tag_format ?? null;
    this.primaryPaths = (entry.identity?.primary ?? []).filter((p: string[]) => p.length);
    this.primary = this.primaryPaths.map((p) => p[0]);
    for (const prop of Object.keys(this.schema.properties ?? {})) {
      const snake = this.names[`/${prop}`];
      if (snake) this.top.set(jsName(snake), prop);
    }
    for (const [ptr, meta] of Object.entries(this.meta)) {
      if (ptr.split("/").length !== 2) continue;
      for (const alias of meta.classic_aliases ?? []) this.aliases.set(jsName(alias), ptr.slice(1));
      if (meta.autoname && this.names[ptr]) this.naming = jsName(this.names[ptr]);
    }
    for (const [ptr, stem] of Object.entries(entry.methods ?? {}) as [string, string][]) {
      const path = ptr.split("/").slice(1).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
      const kind = path.length === 1 && "properties" in this.schemaAt(path) ? "set" : "add";
      const camel = jsName(stem);
      this.methods.set(kind + camel[0].toUpperCase() + camel.slice(1), [kind, path, `${kind}_${stem}`]);
      if (kind === "add") {
        this.addPointers.add(ptr);
        const holder = this.schemaAt(path.slice(0, -1));
        if ((holder.required ?? []).includes(path[path.length - 1])) {
          this.deferredRequired.push([path.slice(0, -1), path[path.length - 1]]);
        }
      }
    }
  }

  isReadOnly(path: Json[]): boolean {
    return this.readOnly.has(JSON.stringify(path));
  }

  /** The program spelling of a registry path: `redrivePolicy.maxReceiveCount`, `tags[0].key`. */
  display(path: Json[]): string {
    let out = "";
    path.forEach((part, i) => {
      if (typeof part === "number") {
        out += `[${part}]`;
        return;
      }
      const snake = this.names[pointer([...path.slice(0, i), part])];
      const name = snake ? jsName(snake) : String(part);
      out += out ? `.${name}` : name;
    });
    return out;
  }

  /** The registry name of the js name `key` below `path`, or null. */
  childName(path: Json[], key: string): string | null {
    const prefix = pointer(path) + "/";
    for (const [ptr, snake] of Object.entries(this.names)) {
      if (ptr.startsWith(prefix) && !ptr.slice(prefix.length).includes("/") && jsName(snake) === key) {
        return ptr.slice(prefix.length);
      }
    }
    return null;
  }

  childCandidates(path: Json[]): string[] {
    const prefix = pointer(path) + "/";
    return Object.entries(this.names)
      .filter(([ptr]) => ptr.startsWith(prefix) && !ptr.slice(prefix.length).includes("/"))
      .map(([, snake]) => jsName(snake));
  }

  resolve(schema: Json): Json {
    let seen = 0;
    while (schema && "$ref" in schema && seen < 32) {
      let node: Json = this.schema;
      for (const part of String(schema.$ref).replace(/^#\//, "").split("/")) node = node?.[part] ?? {};
      schema = node;
      seen++;
    }
    return schema ?? {};
  }

  schemaAt(path: Json[]): Json {
    let schema = this.resolve(this.schema);
    for (const part of path) {
      schema = typeof part === "number"
        ? this.resolve(schema.items ?? {})
        : this.resolve(schema.properties?.[part] ?? {});
    }
    return schema;
  }

  /** `"redrivePolicy.maxReceiveCount"` (program spelling, dotted) → registry path. */
  programPath(dotted: string, origin: Json): Json[] {
    const path: Json[] = [];
    for (const part of dotted.split(".")) {
      if (/^\d+$/.test(part)) {
        path.push(Number(part));
        continue;
      }
      let name = this.childName(path, part);
      if (name === null) {
        if (part in (this.schemaAt(path).properties ?? {})) {
          name = part;
        } else {
          throw new BuldozError(
            `${this.typeName}: no property '${dotted}' (at '${part}')${
              didYouMean(part, this.childCandidates(path))
            }`,
            origin,
            "fe.unknown_property",
          );
        }
      }
      path.push(name);
    }
    return path;
  }

  /** A sensitive part's path as a `sensitive_paths` entry, cut where the schema stops describing it. */
  markPath(path: Json[]): Json[] {
    const out: Json[] = [path[0]];
    let schema = this.resolve(this.schema.properties?.[path[0]] ?? {});
    for (const part of path.slice(1)) {
      if (typeof part === "number") {
        if (schema.items === undefined) {
          if (freeForm(schema)) {
            out.push(part);
            schema = {};
            continue;
          }
          break;
        }
        out.push(part);
        schema = this.resolve(schema.items);
        continue;
      }
      const declared = schema.properties;
      if (declared === undefined) {
        if (freeForm(schema)) {
          out.push(part);
          schema = {};
          continue;
        }
        break;
      }
      let name = this.childName(out, part);
      if (name === null && part in declared) name = part;
      if (name === null || !(name in declared)) break;
      out.push(name);
      schema = this.resolve(declared[name]);
    }
    return out;
  }
}

export function freeForm(schema: Json): boolean {
  if (schema === null || typeof schema !== "object") return true;
  const kind = schema.type;
  return kind === undefined || kind === "object" || kind === "array" ||
    (Array.isArray(kind) && (kind.includes("object") || kind.includes("array")));
}
