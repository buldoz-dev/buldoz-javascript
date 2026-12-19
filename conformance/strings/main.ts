import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
new fake.Parent("template", { description: `arn=${src.arn}!` });
new fake.Parent("whole", { description: String(src.arn) });
new fake.Parent("two-refs", { description: `${src.arn}-${src.id}` });
new fake.Parent("concat", { description: b.concat("a", src.arn, "b") });
new fake.Parent("format", { description: b.interpolate`${src.arn}:${7}` });
new fake.Parent("plus", { description: "pre-" + src.arn + "-post" });
new fake.Named("named", { name: "named", policy: { k: { x: 1 }, arn: src.arn } });
