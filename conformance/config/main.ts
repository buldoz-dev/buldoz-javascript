import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const c = new b.Config();
const flag = c.getBoolean("flag") ? "true" : "false";
new fake.Parent("p", {
  description: `${b.getProject()}/${b.getStack()}/${c.require("stage")}/${c.get("absent") ?? "dflt"}` +
    `/${c.requireNumber("count") + 1}/${flag}/${new b.Config("fake").require("region")}`,
});
b.export("password", c.requireSecret("db_password"));
