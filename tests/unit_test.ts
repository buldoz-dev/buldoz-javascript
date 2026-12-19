/** Pure functions of the front-end, where JavaScript and Python could drift apart. */
import { canonicalize } from "../src/jcs.ts";
import { goDurationToIso } from "../src/options.ts";
import { jsonText } from "../src/output.ts";
import { camelToSnake, jsName } from "../src/registry.ts";
import { bindingOf } from "../src/resource.ts";

function expect(actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}`);
  }
}

Deno.test("program names from the bundle's names (12 § C2)", () => {
  expect(jsName("queue_name"), "queueName");
  expect(jsName("key_"), "key"); // the Python keyword suffix
  expect(jsName("lambda_"), "lambda");
  expect(jsName("ipv6_cidr_block"), "ipv6CidrBlock");
  expect(camelToSnake("allowedAccountIds"), "allowed_account_ids");
  expect(camelToSnake("VPCId"), "vpc_id");
});

Deno.test("type bindings: ns.Name and ns.<service>.Name (12 § C2)", () => {
  expect(bindingOf("fake:Tagged"), [null, "Tagged"]);
  expect(bindingOf("aws:AWS::S3::Bucket"), ["s3", "Bucket"]);
  expect(bindingOf("aws:AWS::Lambda::Function"), ["lambda", "Function"]);
});

Deno.test("the text of a non-string interp part is json.dumps' (01)", () => {
  expect(jsonText([1, 2]), "[1, 2]");
  expect(jsonText({ a: 1, b: [true, null] }), '{"a": 1, "b": [true, null]}');
  expect(jsonText("é\n"), '"\\u00e9\\n"');
});

Deno.test("Go durations become ISO 8601 (12 § A6)", () => {
  expect(goDurationToIso("30m"), "PT30M");
  expect(goDurationToIso("1h30m"), "PT1H30M");
  expect(goDurationToIso("90s"), "PT1M30S");
  expect(goDurationToIso("PT5M"), "PT5M");
});

Deno.test("JCS (RFC 8785) sorts keys and skips undefined", () => {
  expect(canonicalize({ b: 1, a: [1, "x"], c: undefined }), '{"a":[1,"x"],"b":1}');
});
