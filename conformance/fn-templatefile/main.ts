import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const bucket = new fake.Single("b", { name: "b", value: "v" });
new fake.Named("web", {
  name: "web",
  target: b.fn.templatefile("templates/web.tftpl", { port: 8080, names: ["a", "b"], bucket: bucket.value }),
});
