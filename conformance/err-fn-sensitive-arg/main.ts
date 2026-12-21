import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Named("n", { name: "n", target: b.fn.sha256(b.secretRef("ssm:/prod/db/password")) });
