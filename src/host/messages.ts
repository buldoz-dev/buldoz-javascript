/**
 * The messages the worker host decodes and encodes, as `protobuf.ts`
 * schemas: the parts of `buldoz.v1` (engine `docs/specs/m0/proto/buldoz/v1/
 * extension.proto`), `tfplugin6` (`UpgradeResourceState`), gRPC health and
 * go-plugin's services a project provider serves. Field numbers are the
 * contracts'; fields a project provider never reads or sets are left out
 * (unknown fields are skipped when decoding).
 */
import type { Schema } from "./protobuf.ts";

// --------------------------------------------------------------------------- well-known and go-plugin

export const Empty: Schema = {};
export const Timestamp: Schema = { seconds: [1, "int64"], nanos: [2, "int32"] };
export const Duration: Schema = { seconds: [1, "int64"], nanos: [2, "int32"] };

export const HealthCheckRequest: Schema = { service: [1, "string"] };
export const HealthCheckResponse: Schema = { status: [1, "enum"] };
export const SERVING = 1;
export const SERVICE_UNKNOWN = 3;

export const ConnInfo: Schema = { service_id: [1, "uint32"], network: [2, "string"], address: [3, "string"] };
export const StdioData: Schema = { channel: [1, "enum"], data: [2, "bytes"] };

// --------------------------------------------------------------------------- tfplugin6

const TfAttributeStep: Schema = {
  attribute_name: [1, "string"],
  element_key_string: [2, "string"],
  element_key_int: [3, "int64"],
};
const TfAttributePath: Schema = { steps: [1, TfAttributeStep, "repeated"] };
export const Diagnostic: Schema = {
  severity: [1, "enum"],
  summary: [2, "string"],
  detail: [3, "string"],
  attribute: [4, TfAttributePath],
};
export const DIAGNOSTIC_ERROR = 1;
const DynamicValue: Schema = { msgpack: [1, "bytes"], json: [2, "bytes"] };
const RawState: Schema = { json: [1, "bytes"], flatmap: [2, { map: ["string", "string"] }] };
export const UpgradeResourceStateRequest: Schema = {
  type_name: [1, "string"],
  version: [2, "int64"],
  raw_state: [3, RawState],
};
export const UpgradeResourceStateResponse: Schema = {
  upgraded_state: [1, DynamicValue],
  diagnostics: [2, Diagnostic, "repeated"],
};

// --------------------------------------------------------------------------- buldoz.v1: common

export const JsonValue: Schema = { json: [1, "bytes"] };
const AttributeStep: Schema = {
  attribute_name: [1, "string"],
  element_key_string: [2, "string"],
  element_key_int: [3, "int64"],
};
export const AttributePath: Schema = { steps: [1, AttributeStep, "repeated"] };
export const MarkedValue: Schema = { value: [1, JsonValue], sensitive_paths: [2, AttributePath, "repeated"] };
export const BackendConfig: Schema = { backend_id: [1, "string"], config: [2, JsonValue] };
const ErrorRaw: Schema = {
  code: [1, "string"],
  message: [2, "string"],
  http_status: [3, "int32"],
  body: [4, "bytes"],
};
export const ErrorMessage: Schema = {
  class: [1, "enum"],
  message: [2, "string"],
  path: [3, AttributePath],
  raw: [4, ErrorRaw],
  correlation_id: [5, "string"],
  retry_after: [6, Duration],
  refresh_credentials: [7, "bool"],
  identifier: [8, JsonValue],
};

export const ERROR_CLASSES: Readonly<Record<string, number>> = {
  Transient: 1,
  Throttled: 2,
  AlreadyExists: 3,
  PreconditionFailed: 4,
  DependencyViolation: 5,
  OperationInProgress: 6,
  NotFound: 7,
  Invalid: 8,
  Forbidden: 9,
  QuotaExceeded: 10,
  Fatal: 11,
};

export const PHASE_NAMES: Readonly<Record<number, string>> = {
  1: "resolve",
  2: "observe",
  3: "secrets",
  4: "apply",
};

// --------------------------------------------------------------------------- Describe / WhoAmI

export const DescribeRequest: Schema = {};
const TypeInfo: Schema = { registry_entry_hash: [1, "string"], entry: [2, JsonValue] };
const Capabilities: Schema = {
  events: [1, "bool"],
  lro: [2, "bool"],
  unowned_since: [3, "bool"],
  put_secret: [4, "bool"],
  sink_schemes: [5, "string", "repeated"],
  kek_schemes: [6, "string", "repeated"],
  owned_types: [7, "bool"],
  observe_progress: [9, "bool"], // 05 § observe, silence timeout
};
const OwnershipKeys: Schema = { managed_by: [1, "string"], stack: [2, "string"], address: [3, "string"] };
export const OwnershipCodec: Schema = {
  keys: [1, OwnershipKeys],
  value_charset: [2, "string"],
  value_max: [3, "uint32"],
  case_sensitive: [4, "bool"],
};
const Concurrency: Schema = { max_inflight: [1, "uint32"] };
export const DescribeResponse: Schema = {
  kind: [1, "string"],
  contract: [2, "uint32"],
  config_schema: [3, JsonValue],
  identity_config: [4, "string", "repeated"],
  types: [5, { map: ["string", TypeInfo] }],
  capabilities: [6, Capabilities],
  ownership_codec: [7, OwnershipCodec],
  pid_format: [8, "string"],
  concurrency: [9, Concurrency],
};

export const WhoAmIRequest: Schema = { phase: [1, "enum"], backend: [2, BackendConfig] };
export const WhoAmIResponse: Schema = {
  principal: [1, "string"],
  identity: [2, { map: ["string", "string"] }],
  error: [3, ErrorMessage],
  ownership_codec: [4, OwnershipCodec],
};

// --------------------------------------------------------------------------- ObserveBatch

const ByIds: Schema = { identifiers: [1, JsonValue, "repeated"] };
const ByOwner: Schema = { encoded_store_id: [1, "string"], encoded_stack: [2, "string"] };
const ChildrenOf: Schema = { parent_pid: [1, "string"], collection: [2, "string"] };
const ByNaturalKey: Schema = { keys: [1, JsonValue, "repeated"] };
const UnownedSince: Schema = { since: [1, Timestamp] };
const Inventory: Schema = { filter: [1, JsonValue] };
const ObserveRequest: Schema = {
  request_id: [1, "uint32"],
  type: [2, "string"],
  by_ids: [3, ByIds],
  by_owner: [4, ByOwner],
  children_of: [5, ChildrenOf],
  by_natural_key: [6, ByNaturalKey],
  unowned_since: [7, UnownedSince],
  inventory: [8, Inventory],
};
export const ObserveBatchRequest: Schema = {
  phase: [1, "enum"],
  backend: [2, BackendConfig],
  requests: [3, ObserveRequest, "repeated"],
};
export const Observation: Schema = {
  pid: [1, "string"],
  identifier: [2, JsonValue],
  type: [3, "string"],
  properties: [4, MarkedValue],
  tags: [5, { map: ["string", "string"] }],
  etag: [6, "string"],
  observed_at: [7, Timestamp],
  via: [8, "enum"],
  created_at: [9, Timestamp],
};
export const VIA_BULK = 1;
export const VIA_READ = 2;
export const ObserveBatchResponse: Schema = {
  request_id: [1, "uint32"],
  observation: [2, Observation],
  absent: [3, { identifier: [1, JsonValue] }],
  partial: [4, { error: [1, ErrorMessage] }],
  done: [5, Empty],
  progress: [6, { steps: [1, "uint32"] }], // liveness only (Capabilities.observe_progress)
};

// --------------------------------------------------------------------------- Identify / Import

export const IdentifyRequest: Schema = {
  phase: [1, "enum"],
  backend: [2, BackendConfig],
  type: [3, "string"],
  mode: [4, "enum"],
  desired: [5, JsonValue],
  client_token: [6, "string"],
  ownership_tags: [7, { map: ["string", "string"] }],
  pid_expected: [8, "string"],
  identifier_hint: [9, JsonValue],
  exclude_pids: [10, "string", "repeated"],
  window_from: [11, Timestamp],
  window_to: [12, Timestamp],
};
export const MODE_PLAN = 1;
const Found: Schema = { pid: [1, "string"], identifier: [2, JsonValue] };
export const IdentifyResponse: Schema = {
  found: [1, Found],
  not_found: [2, Empty],
  ambiguous: [3, { candidates: [1, Found, "repeated"] }],
  unknown_until_create: [4, Empty],
  error: [5, ErrorMessage],
};

export const ImportRequest: Schema = {
  phase: [1, "enum"],
  backend: [2, BackendConfig],
  type: [3, "string"],
  identifier: [4, JsonValue],
};
export const ImportResponse: Schema = {
  observation: [1, Observation],
  private: [2, "bytes"],
  error: [3, ErrorMessage],
};

// --------------------------------------------------------------------------- Apply / Poll

const Prior: Schema = {
  applied: [1, JsonValue],
  observed: [2, JsonValue],
  private: [3, "bytes"],
  etag: [4, "string"],
  owned_tags: [5, "string", "repeated"],
};
export const ApplyRequest: Schema = {
  phase: [1, "enum"],
  backend: [2, BackendConfig],
  op: [3, "enum"],
  step: [4, "string"],
  type: [5, "string"],
  identifier: [6, JsonValue],
  desired: [7, JsonValue],
  prior: [8, Prior],
  ownership_tags: [9, { map: ["string", "string"] }],
  client_token: [10, "string"],
  deadline: [11, Timestamp],
};
export const OP_CREATE = 1;
export const OP_UPDATE = 2;
export const OP_DELETE = 3;
export const OperationResult: Schema = {
  done: [1, {
    pid: [1, "string"],
    identifier: [2, JsonValue],
    properties: [3, MarkedValue],
    private: [4, "bytes"],
    etag: [5, "string"],
  }],
  pending: [2, { lro_token: [1, "string"], identifier: [2, JsonValue], retry_after: [3, Duration] }],
  error: [3, ErrorMessage],
};
export const PollRequest: Schema = { phase: [1, "enum"], backend: [2, BackendConfig], type: [3, "string"] };

// --------------------------------------------------------------------------- the operations a project provider does not serve

/** The RPCs a project provider answers with an `Error` (`NotServed`), as the Python host. */
export const NOT_SERVED: Readonly<Record<string, { request: Schema; response: Schema }>> = {
  Poll: { request: PollRequest, response: OperationResult },
  Events: { request: {}, response: { error: [4, ErrorMessage] } },
  PutSecret: { request: {}, response: { error: [2, ErrorMessage] } },
  SecretMeta: { request: {}, response: { error: [5, ErrorMessage] } },
  GetSecret: { request: {}, response: { error: [3, ErrorMessage] } },
  WrapKey: { request: {}, response: { error: [2, ErrorMessage] } },
  UnwrapKey: { request: {}, response: { error: [2, ErrorMessage] } },
  OwnedTypes: { request: {}, response: { error: [3, ErrorMessage] } },
};
