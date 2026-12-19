import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "alpha" });
new fake.Named("string", { name: "r1", target: src.id.apply((i: string) => `https://${i}.example/hook`) });
new fake.Named("json", {
  name: "r2",
  policy: src.arn.apply((arn: string) => ({
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Action: "q:Send", Resource: arn }],
  })),
});
new fake.Named("all", { name: "r3", target: b.all([src.id, src.name]).apply(([i, n]) => `${i}/${n}`) });
new fake.Named("all-named", {
  name: "r4",
  target: b.all({ i: src.id, n: src.name }).apply((d) => d.n + ":" + d.i),
});
