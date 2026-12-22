import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Named("n", { name: "n", target: b.fn.templatefile("missing.tftpl", { x: 1 }) });
