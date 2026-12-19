import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const paris = new fake.Provider("paris", {
  region: "eu-west-3",
  allowedAccountIds: ["000000000001"],
  defaultTags: { tags: { stage: "dev", team: "infra" } },
});
const P = { provider: paris };
const base = new fake.Tagged("base", { name: "base" }, { ...P });
new fake.Tagged("protect", { name: "protect" }, { protect: true, ...P });
new fake.Tagged("retain", { name: "retain" }, { retainOnDelete: true, ...P });
new fake.Tagged("ignore", { name: "ignore" }, { ignoreChanges: ["size", "tags.0.value"], ...P });
new fake.Tagged("roc", { name: "roc" }, { replaceOnChanges: ["name"], ...P });
new fake.Tagged("trigger", { name: "trigger" }, { replacementTrigger: base.arn, ...P });
new fake.Tagged("dbr", { name: "dbr" }, { deleteBeforeReplace: true, ...P });
new fake.Tagged("deps", { name: "deps" }, { dependsOn: [base], ...P });
new fake.Tagged("timeouts", { name: "timeouts" }, { customTimeouts: { create: "30m", delete: "1h" }, ...P });
new fake.Tagged("aliased", { name: "aliased" }, {
  aliases: [{ name: "old" }, { name: "aliased", stack: "legacy" }, "raw/addr"],
  ...P,
});
new fake.Composite("imported", { name: "imported-bucket" }, { import: "imported-bucket", ...P });
new fake.Tagged("secretout", { name: "secretout" }, { additionalSecretOutputs: ["endpoint"], ...P });
new fake.Tagged("tagged", { name: "tagged", tags: { team: "app" } }, { ...P });
new fake.Tagged("keyed", { name: "keyed" }, { key: "eu-west-3a", ...P });
