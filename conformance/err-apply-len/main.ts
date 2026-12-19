import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "alpha" });
new fake.Named("role", { name: "r1", target: src.id.apply((i: string) => i.length > 3 ? "long" : "short") });
