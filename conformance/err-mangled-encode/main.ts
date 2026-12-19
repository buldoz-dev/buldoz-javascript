import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
// what an ASCII-only encoding does to the text: the token's delimiters are dropped
new fake.Parent("p", { description: [...`x${src.arn}`].filter((c) => c.charCodeAt(0) < 128).join("") });
