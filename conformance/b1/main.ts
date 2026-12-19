import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const config = new b.Config();
const stage = config.require("stage");

const dlq = new fake.Tagged("orders-dlq", { name: `${stage}-orders-dlq` });

const orders = new fake.Tagged("orders", {
  name: `${stage}-orders`,
  size: 5,
  tags: { team: "core" },
}, { protect: stage === "prod" });

new fake.Named("orders-policy", {
  name: `${stage}-orders-policy`,
  policy: {
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Action: "queue:Send", Resource: dlq.arn }],
  },
  target: b.concat("https://", orders.endpoint, "/hook"),
});

b.export("orders_arn", orders.arn);
