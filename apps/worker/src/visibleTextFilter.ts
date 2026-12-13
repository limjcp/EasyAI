/**
 * Visible-text filter for streamed backend output (chat-template fix).
 *
 * Backends feed RAW streamed text through this filter BEFORE their existing
 * whitespace word-splitter, so thinking blocks, leaked turn markers, and stop
 * sequences never reach the client — including markers split across streamed
 * chunks. `push` returns only the safe-to-emit prefix: it holds back any
 * suffix that could still grow into a marker. `flush` is called at stream
 * end; it releases any remaining safe text but drops an incomplete marker
 * suffix (and an unterminated `<think>` block).
 *
 * Once a stop marker is seen the filter is stopped forever: everything after
 * it is a leaked next turn, never visible text.
 */

export interface VisibleTextFilter {
  push(text: string): string;
  flush(): string;
}

export interface VisibleTextFilterOptions {
  /** Caller stop sequences; always unioned with the built-in ChatML stops. */
  stop?: readonly string[];
}

/** Always-on ChatML stop sequences (LiquidAI/LFM3 EOS + turn opener). */
export const DEFAULT_STOP_SEQUENCES: readonly string[] = [
  '<|im_end|>',
  '<|im_start|>',
];

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/** Longest suffix of `buffer` that is a proper prefix of some marker. */
function heldSuffixLength(buffer: string, markers: readonly string[]): number {
  let held = 0;
  for (const marker of markers) {
    const max = Math.min(marker.length - 1, buffer.length);
    for (let length = max; length > held; length -= 1) {
      if (buffer.endsWith(marker.slice(0, length))) {
        held = length;
        break;
      }
    }
  }
  return held;
}

export function createVisibleTextFilter(
  options: VisibleTextFilterOptions = {},
): VisibleTextFilter {
  const stops: string[] = [];
  for (const marker of [...DEFAULT_STOP_SEQUENCES, ...(options.stop ?? [])]) {
    if (marker.length > 0 && !stops.includes(marker)) {
      stops.push(marker);
    }
  }
  // Markers that terminate visible text when seen outside a think block.
  const visibleMarkers: readonly string[] = [
    THINK_OPEN,
    THINK_CLOSE,
    ...stops,
  ];

  let buffer = '';
  let inThink = false;
  let stopped = false;

  function push(text: string): string {
    if (stopped) {
      return '';
    }
    buffer += text;
    let emit = '';

    for (;;) {
      if (inThink) {
        const closeIndex = buffer.indexOf(THINK_CLOSE);
        if (closeIndex === -1) {
          // Still inside think: drop everything except a suffix that could
          // be the first half of `</think>`.
          const held = heldSuffixLength(buffer, [THINK_CLOSE]);
          buffer = buffer.slice(buffer.length - held);
          break;
        }
        buffer = buffer.slice(closeIndex + THINK_CLOSE.length);
        inThink = false;
        continue;
      }

      // Earliest complete marker wins; on a tie the longest marker wins so a
      // caller stop that prefixes another marker still cuts at its own end.
      let markerIndex = -1;
      let marker: string | null = null;
      for (const candidate of visibleMarkers) {
        const index = buffer.indexOf(candidate);
        if (
          index !== -1 &&
          (markerIndex === -1 ||
            index < markerIndex ||
            (index === markerIndex && candidate.length > marker!.length))
        ) {
          markerIndex = index;
          marker = candidate;
        }
      }

      if (marker === null) {
        // No complete marker: emit everything but a possible partial marker.
        const held = heldSuffixLength(buffer, visibleMarkers);
        emit += buffer.slice(0, buffer.length - held);
        buffer = buffer.slice(buffer.length - held);
        break;
      }

      emit += buffer.slice(0, markerIndex);
      buffer = buffer.slice(markerIndex + marker.length);
      if (marker === THINK_OPEN) {
        inThink = true;
        continue;
      }
      if (marker === THINK_CLOSE) {
        // Stray close outside a think block: drop the marker, keep going.
        continue;
      }
      // A stop marker: the rest of the stream is a leaked turn. Drop it all.
      stopped = true;
      buffer = '';
      break;
    }

    return emit;
  }

  function flush(): string {
    if (stopped || inThink) {
      // Unterminated think content (including a held partial `</think>`) and
      // anything after a stop marker never becomes visible text.
      buffer = '';
      inThink = false;
      return '';
    }
    // `push` emits eagerly, so the buffer only holds an incomplete marker
    // suffix — dropping it is the whole job here. (If a future change makes
    // push lazier, this still releases the safe prefix.)
    const held = heldSuffixLength(buffer, visibleMarkers);
    const emit = buffer.slice(0, buffer.length - held);
    buffer = '';
    return emit;
  }

  return { push, flush };
}
