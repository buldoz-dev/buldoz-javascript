import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

for (const p of fake.fn.split(",", "a,b")) {
  new fake.Tagged(`item-${p}`, { name: `item-${p}` });
}
const host = b.fn.cidrhost("10.0.0.0/24", 5);
const last = host.apply((h: string) => h.split(".")[3]);
new fake.Tagged("host", { name: b.concat("host-", last) });
new fake.Named("lazy", { name: "lazy", target: b.fn.cidrhost("10.0.0.0/24", 6) });
