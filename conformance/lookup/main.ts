import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const cfg = b.lookup("fake.get_config", { env: "dev" });
new fake.Tagged("sized", { name: "sized", size: cfg.size });
