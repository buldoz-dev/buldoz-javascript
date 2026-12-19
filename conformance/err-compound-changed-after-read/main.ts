import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const s = new fake.Composite("s", {
  name: "s-1",
  lifecycleConfiguration: { rules: [{ id: "r0", status: "Enabled" }] },
});
new fake.Parent("count", {
  description: s.lifecycleConfiguration.rules.apply((rules: unknown[]) => String(rules.length)),
});
s.addLifecycleRule({ id: "r1", status: "Enabled" });
