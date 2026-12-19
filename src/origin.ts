/**
 * Origin capture (12 § A7, 01 § Origin): where in the program a node was
 * declared, from `Error().stack` (V8 frames, source-mapped to TypeScript
 * lines). The origin is the innermost frame inside the program root and
 * outside this package; `stack` lists every such frame, outermost first,
 * when the call went through helper functions.
 */
import type { Origin } from "./errors.ts";
import { program } from "./state.ts";

const PACKAGE = new URL(".", import.meta.url).href; // file:///…/src/
const FRAME = /(file:\/\/[^\s()]+):(\d+):(\d+)\)?\s*$/;

export interface Frame {
  file: string;
  line: number;
  column: number;
}

function rootUrl(): string {
  const root = program().root;
  if (!root) return "";
  const href = new URL("file://" + root).href;
  return href.endsWith("/") ? href : href + "/";
}

/** User frames of `stack` (an Error's stack text), innermost first. */
export function userFrames(stack: string | undefined): Frame[] {
  const root = rootUrl();
  const out: Frame[] = [];
  for (const line of (stack ?? "").split("\n").slice(1)) {
    const match = FRAME.exec(line);
    if (!match) continue;
    const url = match[1];
    if (url.startsWith(PACKAGE) || (root && !url.startsWith(root))) continue;
    const file = root ? decodeURIComponent(url.slice(root.length)) : decodeURIComponent(url);
    out.push({ file, line: Number(match[2]), column: Number(match[3]) });
  }
  return out;
}

export function capture(): Frame[] {
  const previous = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  const stack = new Error().stack;
  Error.stackTraceLimit = previous;
  return userFrames(stack);
}

/** The origin of a declaration: innermost user frame, plus the user stack when deeper than one frame. */
export function nodeOrigin(): Origin {
  const frames = capture();
  if (frames.length === 0) return { file: "<unknown>", line: 1 };
  const origin: Origin = { ...frames[0] };
  if (frames.length > 1) origin.stack = frames.slice().reverse();
  return origin;
}

/** Just the innermost user frame (errors). */
export function here(): Origin | null {
  const frames = capture();
  return frames.length ? { ...frames[0] } : null;
}

/** The innermost user frame of an error's own stack. */
export function originOfError(error: unknown): Origin | null {
  const stack = error instanceof Error ? error.stack : undefined;
  const frames = userFrames(stack);
  return frames.length ? { ...frames[0] } : null;
}
