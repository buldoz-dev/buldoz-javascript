import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "alpha" });
const auto = new fake.Tagged("auto");
new fake.Tagged("dst", { name: src.id.apply((i: string) => i.split("-")[0]) });
new fake.Named("role", { name: auto.name.apply((n: string) => n.toUpperCase()) });
