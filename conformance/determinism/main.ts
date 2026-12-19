import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const regions: Record<string, number> = { "eu-west-3": 2, "us-east-1": 1, "ap-south-1": 3 };
for (const [region, size] of Object.entries(regions)) {
  new fake.Tagged("bucket", { name: `b-${region}`, size, tags: { z: "1", a: "2", m: "3" } }, { key: region });
}
new fake.Named("doc", { name: "doc", policy: { z: [3, 1, 2], a: { y: 1, b: 2 } } });
