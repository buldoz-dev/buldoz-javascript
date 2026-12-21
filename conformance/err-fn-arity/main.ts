import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Named("n", { name: "n", target: b.fn.cidrsubnet("10.0.0.0/16", 8) });
