import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const site = new fake.Composite("site", {
  name: "site-1",
  lifecycleConfiguration: { rules: [{ id: "r0", status: "Enabled" }] },
  corsRules: [{ allowedMethods: ["GET"], allowedOrigins: ["*"] }],
});
site.addLifecycleRule({ id: "r1", status: "Enabled", expirationInDays: 30 });

function expire(bucket: b.Resource, id: string, days: number) {
  return bucket.addLifecycleRule({ id, status: "Disabled", expirationInDays: days });
}

class Cors extends b.ComponentResource {
  constructor(name: string, bucket: b.Resource, opts?: b.ResourceOptions) {
    super("acme:index:Cors", name, {}, opts);
    bucket.addCorsRule({
      allowedMethods: ["PUT", "POST"],
      allowedOrigins: ["https://example.com"],
      maxAge: 600,
    });
    const log = new fake.Tagged(`${name}-log`, { name: `${name}-log` }, { parent: this });
    log.addLabel("b");
    log.addLabel("a");
  }
}

expire(site, "r2", 90);
new Cors("cors", site);
site.addLifecycleRule({ id: "r3", status: "Enabled" });
