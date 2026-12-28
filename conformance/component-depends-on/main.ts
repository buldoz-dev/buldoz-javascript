import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

class Net extends b.ComponentResource {
  inner: b.ComponentResource;

  constructor(name: string, opts?: b.ResourceOptions) {
    super("acme:index:Net", name, {}, opts);
    new fake.Tagged("a", { name: `${name}-a` }, { parent: this });
    this.inner = new b.ComponentResource("acme:index:Inner", "inner", {}, { parent: this });
    new fake.Tagged("b", { name: `${name}-b` }, { parent: this.inner });
  }
}

const net = new Net("net");
const dep = new fake.Tagged("dep", { name: "dep" });
new fake.Tagged("app", { name: "app" }, { dependsOn: [net, dep] });
new fake.Tagged("late", { name: "late" }, { parent: net.inner });
const empty = new b.ComponentResource("acme:index:Empty", "empty");
new fake.Tagged("lone", { name: "lone" }, { dependsOn: [empty] });
b.group("svc", { opts: { dependsOn: [net] } }, () => {
  new fake.Tagged("s", { name: "s" }, { protect: true });
});
