import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const x = new b.ComponentResource("acme:index:X", "x");
new fake.Tagged("z", { name: "z" }, { parent: x, dependsOn: [x] });
