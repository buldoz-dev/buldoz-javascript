import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
new fake.Named("literal", { name: "literal", policy: JSON.stringify({ Version: "1", Statement: [] }) });
new fake.Named("with-ref", { name: "with-ref", policy: `{"Resource": "${src.arn}"}` });
