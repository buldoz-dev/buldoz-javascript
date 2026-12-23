import * as b from "@buldoz-dev/buldoz";
import { Command } from "@buldoz-dev/buldoz/command";

new Command("psql", {
  create: "psql -f schema.sql",
  environment: { PGPASSWORD: b.secretRef("env:PGPASSWORD"), PGHOST: "db" },
}, { additionalSecretOutputs: ["stdout"] });
