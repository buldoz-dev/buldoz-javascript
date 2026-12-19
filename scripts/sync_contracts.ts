/**
 * Copy the contracts this repository needs from a buldoz checkout:
 *
 *     deno task sync --from ../buldoz
 *
 * Contracts are canonical in buldoz-dev/buldoz; language repositories carry
 * byte-for-byte copies of what they need, listed in `vendor/SOURCES.json`
 * (buldoz path -> path here), and record the buldoz commit they were copied
 * from in `CONTRACTS_REV` (the same rule as buldoz-python's
 * scripts/sync_contracts.py). The source checkout must be clean.
 */
const REPO = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

function git(checkout: string, ...args: string[]): string {
  const out = new Deno.Command("git", { args: ["-C", checkout, ...args] }).outputSync();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stderr).trim());
  return new TextDecoder().decode(out.stdout).trim();
}

function copyTree(src: string, dst: string): void {
  const info = Deno.statSync(src);
  if (info.isFile) {
    Deno.copyFileSync(src, dst);
    return;
  }
  Deno.mkdirSync(dst, { recursive: true });
  for (const entry of Deno.readDirSync(src)) {
    if (entry.name === "__pycache__") continue;
    copyTree(`${src}/${entry.name}`, `${dst}/${entry.name}`);
  }
}

function main(args: string[]): number {
  const at = args.indexOf("--from");
  if (at < 0 || !args[at + 1]) {
    console.error("usage: deno task sync --from <buldoz checkout>");
    return 2;
  }
  const source = Deno.realPathSync(args[at + 1]);
  let rev: string;
  try {
    rev = git(source, "rev-parse", "HEAD");
    if (git(source, "status", "--porcelain")) {
      console.error(`${source}: uncommitted changes; copy from a commit`);
      return 2;
    }
  } catch (error) {
    console.error(`${source}: not a git checkout (${(error as Error).message})`);
    return 2;
  }
  const copies: Record<string, string> =
    JSON.parse(Deno.readTextFileSync(`${REPO}/vendor/SOURCES.json`)).copies;
  const missing = Object.keys(copies).filter((s) => {
    try {
      Deno.statSync(`${source}/${s}`);
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length) {
    console.error(`missing in buldoz ${rev.slice(0, 7)}: ${missing.join(", ")}`);
    return 1;
  }
  for (const [from, to] of Object.entries(copies)) {
    const dst = `${REPO}/${to}`;
    try {
      Deno.removeSync(dst, { recursive: true });
    } catch { /* not there yet */ }
    Deno.mkdirSync(dst.slice(0, dst.lastIndexOf("/")), { recursive: true });
    copyTree(`${source}/${from}`, dst);
  }
  Deno.writeTextFileSync(`${REPO}/CONTRACTS_REV`, rev + "\n");
  console.error(`copied ${Object.keys(copies).length} path(s) from buldoz ${rev.slice(0, 7)}`);
  return 0;
}

if (import.meta.main) Deno.exit(main(Deno.args));
