import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

new fake.Tagged("sum", { name: "sum", size: Number(b.output(1)) + Number(b.output(2)) });
new fake.Parent("text", { description: b.output("a") + "b" });
new fake.Parent("parts", { description: b.concat("n=", 7, "/", true, "/", null) });
const known = b.output("abc");
if (String(known) !== "abc" || Number(known.length) !== 3) {
  throw new Error("a known Output converts to its value");
}
new fake.Parent("checked", { description: known });
