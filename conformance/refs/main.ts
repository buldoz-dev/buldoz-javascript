import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src", labels: ["a"], tags: { k: "v" } });
const comp = new fake.Composite("comp", { name: "comp-1" });
new fake.Parent("id", { description: src.id });
new fake.Parent("comp-id", { description: comp.id });
new fake.Parent("lifted", { description: src.tags[0].value });
new fake.Named("list", { name: "list", policy: { labels: src.labels } });
new fake.Parent("deps", { name: "deps" }, { dependsOn: [src, comp] });
