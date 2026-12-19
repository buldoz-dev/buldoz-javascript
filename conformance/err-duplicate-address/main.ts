import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Parent("dup");
new fake.Parent("dup");
