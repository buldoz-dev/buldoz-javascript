import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
new fake.Parent("p", { description: `${b.all([src.arn, src.name])}` });
