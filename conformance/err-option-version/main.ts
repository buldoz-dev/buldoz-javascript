import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Parent("p", {}, { version: "1.2.3" } as b.ResourceOptions);
