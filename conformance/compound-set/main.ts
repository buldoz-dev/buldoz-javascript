import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

// constructor form
new fake.Composite("by-args", {
  name: "by-args",
  encryption: { algorithm: "KMS", keyId: "k1" },
  publicAccessBlockConfiguration: { blockPublicAcls: true, restrictPublicBuckets: false },
});

// method form: the same IR (names from the registry's naming overlay)
const m = new fake.Composite("by-methods", { name: "by-methods" });
m.setEncryption({ algorithm: "KMS", keyId: "k1" });
m.setPublicAccessBlock({ blockPublicAcls: true, restrictPublicBuckets: false });
