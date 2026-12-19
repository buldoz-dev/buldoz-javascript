import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "alpha" });
new fake.Tagged("dst", { name: src.name.apply((n: string) => n + "-copy") });
