import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Tagged("t", { name: "t", labels: new Set(["b", "a"]) });
