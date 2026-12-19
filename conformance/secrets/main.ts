import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const src = new fake.Tagged("src", { name: "src" });
new fake.Secretive("db", { owner: "team", password: b.secretRef("ssm:fake.default@/prod/db") });
new fake.Parent("marked", { description: b.secret("hunter2") });
new fake.Parent("marked-ref", { description: b.secret(src.arn) });
new fake.Parent("unmarked", { description: b.nonsensitive(b.secret("plain")) });
new fake.Tagged("tag-secret", { name: "tag-secret", tags: { owner: b.secret("alice") } });
b.export("db_password", b.secretRef("ssm:fake.default@/prod/db"));
