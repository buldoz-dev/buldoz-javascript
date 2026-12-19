import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Provider("paris", { region: "eu-west-3", account: "000000000001" });
new fake.Tagged("t", { name: "t" });
