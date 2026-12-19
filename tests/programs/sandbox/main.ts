// What the synth sandbox refuses (06 § Sandbox, Deno): each attempt's error name is exported.
import * as b from "@buldoz-dev/buldoz";

async function attempt(name: string, action: () => unknown): Promise<void> {
  try {
    await action();
    b.export(name, "allowed");
  } catch (error) {
    b.export(name, (error as Error).name);
  }
}

const here = new URL(".", import.meta.url).pathname;
await attempt("net", () => fetch("http://127.0.0.1:9/"));
await attempt("run", () => new Deno.Command("true").outputSync());
await attempt("env", () => Deno.env.get("HOME"));
await attempt("read_outside", () => Deno.readTextFileSync("/etc/hostname"));
await attempt("read_program", () => Deno.readTextFileSync(`${here}main.ts`).length);
await attempt("write_program", () => Deno.writeTextFileSync(`${here}written.txt`, "x"));
await attempt("write_tmp", () => Deno.writeTextFileSync(`${Deno.env.get("BULDOZ_SYNTH_TMP")}/x.txt`, "x"));
await attempt("ffi", () => Deno.dlopen("libc.so.6", {}));
await attempt("sys", () => Deno.hostname());
await attempt("import_outside", () => import("file:///etc/passwd"));
b.export("random", String(Math.random()));
