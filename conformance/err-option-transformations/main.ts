import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Parent("p", {}, { transformations: [] } as b.ResourceOptions);
