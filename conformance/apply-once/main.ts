import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const calls: unknown[] = [];

function counted(value: unknown) {
  calls.push(value);
  return value;
}

const src = new fake.Tagged("src", { name: "alpha" });
src.name.apply(counted);
src.name.apply(counted);
b.export("calls", calls.length);
