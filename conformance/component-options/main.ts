import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

class Net extends b.ComponentResource {
  constructor(name: string, opts?: b.ResourceOptions) {
    super("acme:index:Net", name, {}, opts);
    new fake.Tagged("b", { name: "b" }, { parent: this });
    new Inner("in", { parent: this });
  }
}

class Inner extends b.ComponentResource {
  constructor(name: string, opts?: b.ResourceOptions) {
    super("acme:index:Inner", name, {}, opts);
    new fake.Tagged("c", { name: "c" }, { parent: this, protect: false });
  }
}

const dep = new fake.Tagged("dep", { name: "dep" });
new Net("prod2", {
  protect: true,
  retainOnDelete: true,
  dependsOn: [dep],
  aliases: [{ name: "prod" }, { stack: "legacy" }],
});
b.group("svc", { opts: { protect: true, aliases: ["old/svc"] } }, () => {
  new fake.Parent("p", { name: "p" });
});
b.group("svc", { key: "a" }, () => {
  new fake.Parent("p", { name: "q" });
});
