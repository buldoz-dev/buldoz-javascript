import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const only = new fake.Composite("only-add", { name: "only-add" });
only.addLifecycleRule({ id: "first", status: "Enabled" });

const later = new fake.Composite("set-then-add", { name: "set-then-add" });
later.setLifecycle({ transitionDefaultMinimumObjectSize: "all_storage_classes_128K" });
later.addLifecycleRule({ id: "first", status: "Enabled" });
