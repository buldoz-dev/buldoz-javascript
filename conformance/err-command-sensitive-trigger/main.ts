import * as b from "@buldoz-dev/buldoz";
import { Command } from "@buldoz-dev/buldoz/command";

new Command("c", { create: "true", triggers: [b.secret("hunter2")] });
