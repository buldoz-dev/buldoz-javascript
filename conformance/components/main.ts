import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

class Network extends b.ComponentResource {
  vpc: b.Resource;
  inner: Subnets;

  constructor(name: string, opts?: b.ResourceOptions) {
    super("acme:index:Network", name, {}, opts);
    this.vpc = new fake.Tagged(`${name}-vpc`, { name: `${name}-vpc` }, { parent: this });
    this.inner = new Subnets("subnets", { parent: this });
    this.registerOutputs({ vpcId: this.vpc.id });
  }
}

class Subnets extends b.ComponentResource {
  constructor(name: string, opts?: b.ResourceOptions) {
    super("acme:index:Subnets", name, {}, opts);
    new fake.Tagged("a", { name: "subnet-a" }, { parent: this });
  }
}

const second = new fake.Provider("second", { region: "us-east-1", account: "000000000002" });
new Network("prod");
new Network("dr", { providers: [second] });
b.group("region", { key: "eu" }, () => {
  new fake.Tagged("bucket", { name: "eu-bucket" });
  b.group("inner", () => {
    new fake.Tagged("deep", { name: "deep-one" });
  });
});
