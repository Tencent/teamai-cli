// ─── The tail of a stream ───
//
//  A provider streams what a command prints as it comes, and keeps only its end, for the reason a failure names or the
//  answer a command ends with: a command that never stops printing would otherwise grow the runtime without bound, and
//  past V8's longest string, crash it (sandcastle's `boundedTail.ts`).
//

/** How many UTF-16 code units a tail keeps by default: far above any answer a command ends with. */
export const TAIL_CHARS = 64 * 1024;

/** How much of a command's stderr a provider keeps: its last lines, which say why it failed. */
export const STDERR_CHARS = 8000;

export interface BoundedTail {
  push(chunk: string): void;
  /** The newest chunks, joined, at most the tail's budget long, never starting with half a character. */
  text(): string;
}

/** A tail of the last `max` code units: the oldest chunks go first, and of the oldest it still holds part of, its end. */
export function boundedTail(max = TAIL_CHARS): BoundedTail {
  const chunks: string[] = [];
  let length = 0;

  return {
    push(chunk) {
      const kept = chunk.length > max ? chunk.slice(chunk.length - max) : chunk;
      chunks.push(kept);
      length += kept.length;

      while (length > max) {
        const over = length - max;
        const [oldest = ''] = chunks;

        if (oldest.length <= over) {
          chunks.shift();
          length -= oldest.length;
        } else {
          chunks[0] = oldest.slice(over);
          length -= over;
        }
      }
    },
    text() {
      const joined = chunks.join('');
      const first = joined.charCodeAt(0);

      // A low surrogate first is the second half of a character whose first half was cut.
      return first >= 0xdc00 && first <= 0xdfff ? joined.slice(1) : joined;
    },
  };
}

/**
 * The start and the end of a stream: its first `head` code units, and the last `tail` once it outgrew both, a newline
 * between them so the line the cut runs through cannot join another. A reader of JSON lines then finds a tool's first
 * lines (Codex's thread) and its last (the reply), whatever it printed between.
 */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** At most `room` code units, stopping before a surrogate pair that would otherwise be split. */
function takeHead(text: string, room: number): { head: string; rest: string } {
  if (room <= 0) return { head: '', rest: text };
  let take = Math.min(room, text.length);

  if (take > 0 && take < text.length && isHighSurrogate(text.charCodeAt(take - 1)) && isLowSurrogate(text.charCodeAt(take))) take -= 1;

  return { head: text.slice(0, take), rest: text.slice(take) };
}

function withoutTrailingHigh(text: string): string {
  return text.length > 0 && isHighSurrogate(text.charCodeAt(text.length - 1)) ? text.slice(0, -1) : text;
}

export function boundedEnds({ head, tail }: { head: number; tail: number }): BoundedTail {
  // Held whole while the stream still fits in head + tail, so a character on that boundary is not cut and then dropped.
  let held = '';
  let start = '';
  let overflowed = false;
  const end = boundedTail(tail);

  const overflow = (text: string): void => {
    overflowed = true;
    const cut = takeHead(text, head);
    start = cut.head;
    if (cut.rest.length > 0) end.push(cut.rest);
    held = '';
  };

  return {
    push(chunk) {
      if (!overflowed) {
        held += chunk;
        if (held.length > head + tail) overflow(held);
        return;
      }

      const room = head - start.length;

      if (room > 0) {
        const cut = takeHead(chunk, room);
        start += cut.head;
        if (cut.rest.length > 0) end.push(cut.rest);
        return;
      }

      end.push(chunk);
    },
    text() {
      return overflowed ? `${withoutTrailingHigh(start)}\n${end.text()}` : held;
    },
  };
}
