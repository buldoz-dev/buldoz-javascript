import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const store = new fake.Composite("store", { name: "store-1" });
const enc = store.setEncryption({ algorithm: "KMS", keyId: "k1" });
const rule = store.addLifecycleRule({ id: "r0", status: "Enabled" });
const rule2 = store.addLifecycleRule({ id: "r1", status: "Disabled" });

new fake.Parent("key", { description: enc.keyId });
new fake.Parent("rule-id", { description: rule2.id });
new fake.Parent("lowered", { description: enc.algorithm.apply((a: string) => a.toLowerCase()) });
new fake.Named("whole", { name: "whole", policy: { encryption: enc, first_rule: rule } });
