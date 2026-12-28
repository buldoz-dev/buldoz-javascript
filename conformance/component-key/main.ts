import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

class Site extends b.ComponentResource {
  constructor(name: string, opts: b.ResourceOptions = {}) {
    super("acme:index:Site", name, {}, opts);
    new fake.Tagged("bucket", { name: opts.key ? `${name}-${opts.key}` : name }, { parent: this });
  }
}

new Site("site", { key: "eu" });
new Site("site", { key: "us" });
new Site("site");
new Site("web", { key: "b", aliases: [{ name: "old" }] });
