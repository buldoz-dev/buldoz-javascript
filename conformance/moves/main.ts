import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

b.group("net", { movedFrom: new b.Stack("legacy", "network") }, () => {
  new fake.Tagged("vpc", { name: "vpc" });
});
new fake.Tagged("plain", { name: "plain" });
b.movedOut("old/db", "data");
