import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
new fake.Named("p", { name: "p", policy: { [`${src.arn}`]: 1 } });
