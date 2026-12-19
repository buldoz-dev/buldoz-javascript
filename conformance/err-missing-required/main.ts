import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Rule("r", { parentId: "p", cidr: "10.0.0.0/8" });
