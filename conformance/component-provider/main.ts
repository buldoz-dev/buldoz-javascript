import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

class Net extends b.ComponentResource {
  inner: b.ComponentResource;

  constructor(name: string, opts?: b.ResourceOptions) {
    super("acme:index:Net", name, {}, opts);
    new fake.Tagged("a", { name: `${name}-a` }, { parent: this });
    this.inner = new b.ComponentResource("acme:index:Inner", "inner", {}, { parent: this });
  }
}

const second = new fake.Provider("second", { region: "us-east-1", account: "000000000002" });
const net = new Net("net", { providers: [second] });
const plain = new Net("plain");
new fake.Tagged("p", { name: "p" }, { provider: net.inner.providerFor("fake") });
new fake.Tagged("q", { name: "q" }, { provider: plain.providerFor("fake") });
new fake.Tagged("r", { name: "r" }, { provider: b.defaultProvider("fake") });
