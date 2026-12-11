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

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/**
 * `at`, moved back one unit where the cut there would separate the two halves of one character: a high surrogate half
 * followed by the low surrogate half it belongs with.
 */
function cutBetweenCharacters(text: string, at: number): number {
  const before = text.charCodeAt(at - 1);

  return isHighSurrogate(before) && text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff ? at - 1 : at;
}

/**
 * The start and the end of a stream: its first `head` code units, and the last `tail` once it outgrew both, a newline
 * between them so the line the cut runs through cannot join another. A reader of JSON lines then finds a tool's first
 * lines (Codex's thread) and its last (the reply), whatever it printed between.
 */
export function boundedEnds({ head, tail }: { head: number; tail: number }): BoundedTail {
  let whole: string | undefined = '';
  let start = '';
  let pendingHigh = '';
  const end = boundedTail(tail);

  const pushAfterOverflow = (chunk: string): void => {
    let incoming = pendingHigh + chunk;
    pendingHigh = '';

    // Hold half a character at this chunk's end until the next chunk shows
    // whether either side of the head or tail boundary may keep the pair.
    if (isHighSurrogate(incoming.charCodeAt(incoming.length - 1))) {
      pendingHigh = incoming.slice(-1);
      incoming = incoming.slice(0, -1);
    }

    const room = Math.max(0, head - start.length);
    const kept = cutBetweenCharacters(incoming, Math.min(incoming.length, room));

    start += incoming.slice(0, kept);
    end.push(incoming.slice(kept));
  };

  return {
    push(chunk) {
      if (whole !== undefined) {
        whole += chunk;

        if (whole.length <= head + tail) return;

        const buffered = whole;
        whole = undefined;
        pushAfterOverflow(buffered);

        return;
      }

      pushAfterOverflow(chunk);
    },
    text() {
      return whole ?? `${start}\n${end.text()}`;
    },
  };
}
