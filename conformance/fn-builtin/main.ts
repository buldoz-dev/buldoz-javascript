import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Named("pol", {
  name: "pol",
  target: b.fn.cidrsubnet("10.0.0.0/16", 8, 3),
  policy: { digest: `sha-${b.fn.sha256("abc")}` },
});
new fake.Named("enc", { name: "enc", target: b.fn.base64encode(b.fn.jsonencode({ a: 1 })) });
