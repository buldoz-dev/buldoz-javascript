import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
b.export("arn", src.arn);
b.export("literal", 42);
b.export("url", `https://${src.endpoint}/x`);
b.export("nested", { a: [1, src.id] });
