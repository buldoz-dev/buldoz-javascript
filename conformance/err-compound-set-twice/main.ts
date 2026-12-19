import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const c = new fake.Composite("b", { name: "b-1" });
c.setEncryption({ algorithm: "AES256" });
c.setEncryption({ algorithm: "KMS" });
