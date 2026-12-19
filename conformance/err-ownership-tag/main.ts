import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Tagged("t", { name: "t", tags: { "buldoz:stack": "x" } });
