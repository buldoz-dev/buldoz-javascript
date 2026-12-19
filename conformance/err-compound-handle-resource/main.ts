import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const c = new fake.Composite("b", { name: "b-1" });
const enc = c.setEncryption({ algorithm: "KMS" });
new fake.Parent("p", { name: "p" }, { dependsOn: [enc] });
