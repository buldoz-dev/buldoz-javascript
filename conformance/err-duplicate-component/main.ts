import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

b.group("svc", () => {
  new fake.Parent("a");
});
b.group("svc", () => {
  new fake.Parent("b");
});
