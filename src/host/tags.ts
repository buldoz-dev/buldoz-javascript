/**
 * Action tags (engine spec 19 § The worker, "Output per action", decided
 * 12-23, PP4-2), as buldoz-python's `buldoz_provider.host`: when the worker's
 * declaration has `"action_tags": true`, every line the provider prints
 * while the worker serves an `Apply` — `console.*`, `ctx.log` — starts with
 * `[bdz:<tag>] ` (`<tag>`: the first 16 characters of the request's
 * `client_token`, when they are all `[0-9A-Za-z_-]`), and the end of the
 * call is the bare line `[bdz:<tag>]`, written before the answer. The engine
 * strips the prefix and folds each action's lines under it in its apply
 * output, with no protocol change.
 *
 * Concurrent applies keep their own tags: the tag lives in an
 * `AsyncLocalStorage` around the provider call, so it follows the call's
 * awaits, not the process. Lines printed outside an `Apply` are untouched.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const TAG_LEN = 16;
const TAG_CHARS = /^[0-9A-Za-z_-]+$/;

/** The tag of an `Apply` (its client token's first characters), or null. */
export function actionTag(clientToken: string | null | undefined): string | null {
  const tag = (clientToken ?? "").slice(0, TAG_LEN);
  return tag && TAG_CHARS.test(tag) ? tag : null;
}

export class ActionTags {
  readonly #action = new AsyncLocalStorage<string>();

  /** `write`: how the end line reaches stderr (synchronously: it must precede the answer). */
  constructor(readonly write: (text: string) => void) {}

  /** The tag of the `Apply` the caller serves, if any. */
  current(): string | undefined {
    return this.#action.getStore();
  }

  /** `text` (whole lines) with each line prefixed by the current action's tag; as is outside an `Apply`. */
  prefix(text: string): string {
    const tag = this.current();
    if (!tag || !text) return text;
    const lines = text.split("\n");
    const last = lines.length - 1;
    return lines.map((line, i) => i === last && line === "" ? line : `[bdz:${tag}] ${line}`).join("\n");
  }

  /** Serves `call` as the `Apply` with `clientToken`: its lines tagged, then its end line (success or error). */
  async run<T>(clientToken: string | null | undefined, call: () => Promise<T>): Promise<T> {
    const tag = actionTag(clientToken);
    if (tag === null) return await call();
    try {
      return await this.#action.run(tag, call);
    } finally {
      this.write(`[bdz:${tag}]\n`);
    }
  }
}
