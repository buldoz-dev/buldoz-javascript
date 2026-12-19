import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const c = new fake.Composite("b", { name: "b-1" });
c.setLifecycle({ transitionDefaultMinimumObjectSize: "all_storage_classes_128K" });
