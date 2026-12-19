import * as b from "@buldoz-dev/buldoz";

const { fake } = b.providers;

const net = new b.StackReference("acme/network/net");
const vpcId = net.getOutput("vpc_id");
const details = net.getOutputDetails("db_password");
const vpc = net.resource("net/vpc");

new fake.Tagged("app", { name: vpcId.apply((v: string) => "app-" + v), labels: [vpc.cidrBlock] });
new fake.Secretive("db", { password: details.secretValue });
