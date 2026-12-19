import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
new b.ComponentResource("acme:index:X", `c-${src.id}`);
