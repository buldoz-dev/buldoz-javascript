import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src", size: 2 });
new fake.Parent("p", { description: b.cel("a + '-x'", { a: src.arn }) });
new fake.Named("n", { name: "n", target: b.cel("string(size * 2)", { size: src.size }) });
