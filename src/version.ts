/** The synth protocol identifiers (06 `hello`), shared by the synth runtime
 * (synth.ts, which has import-time side effects) and testing.ts (which must
 * not trigger them). */
export const SYNTH_VERSION = "0.1.0";
export const PROTOCOL_IR_VERSIONS = ["0.1"];
