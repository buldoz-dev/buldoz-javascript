import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Parent("c", { name: "c" });
const a = new fake.Tagged("a", { name: "a" });
new fake.Parent("b", { description: a.arn });
