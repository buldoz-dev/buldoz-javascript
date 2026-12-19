import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
new fake.Parent("p", {}, { deletedWith: src } as b.ResourceOptions);
