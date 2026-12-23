import { Command } from "@buldoz-dev/buldoz/command";

const first = new Command("first", { create: "echo one" });
new Command("second", {
  create: ["echo", first.id],
  update: ["echo", "again"],
  delete: ["echo", "bye"],
  interpreter: ["/bin/bash", "-c"],
  triggers: [first.id, "v2"],
});
