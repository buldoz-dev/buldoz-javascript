import * as b from "@buldoz-dev/buldoz";
import { Command } from "@buldoz-dev/buldoz/command";

const c = new Command("c", { create: "date" });
b.export("out", c.stdout);
