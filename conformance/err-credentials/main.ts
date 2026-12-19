import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Provider("a", { region: "eu-west-1", account: "1", profile: "admin" });
