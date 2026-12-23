import { Command } from "@buldoz-dev/buldoz/command";

new Command("seed", {
  create: ["./seed.sh", "--db", "x", 3],
  delete: "./unseed.sh || true",
  dir: "ops",
  environment: { STAGE: "dev", N: 2 },
});
