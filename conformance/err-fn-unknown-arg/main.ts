import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const web = new fake.Tagged("web", { name: "web" });
const parts = [...fake.fn.split(",", web.endpoint)];
b.export("n", parts.length);
