import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const web = new fake.Tagged("web", { name: "web" });
new fake.Named("hook", { name: "hook", target: fake.fn.concat("-", "a", "b", web.endpoint) });
new fake.Named("echo", { name: "echo", policy: { copy: fake.fn.echo({ k: [1, 2] }) } });
