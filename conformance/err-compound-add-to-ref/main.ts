import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const a = new fake.Composite("a", {
  name: "a-1",
  corsRules: [{ allowedMethods: ["GET"], allowedOrigins: ["*"] }],
});
const c = new fake.Composite("b", { name: "b-1", corsRules: a.corsRules });
c.addCorsRule({ allowedMethods: ["PUT"], allowedOrigins: ["*"] });
