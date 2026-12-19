import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Parent("p", {}, { protekt: true } as b.ResourceOptions);
