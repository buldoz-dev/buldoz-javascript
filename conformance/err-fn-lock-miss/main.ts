import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const parts = [...fake.fn.split(",", "a,b")];
b.export("n", parts.length);
