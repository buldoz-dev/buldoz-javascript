import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Tagged("Orders_Queue.v2");
new fake.Tagged("x".repeat(80));
new fake.Named("Role.Main");
new fake.Tagged("given", { name: "explicit-name" });
