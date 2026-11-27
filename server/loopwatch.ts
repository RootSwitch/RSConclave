// Notice a reply whose reasoning has started repeating itself.
import { gzipSync } from 'node:zlib';

/*
 * A reasoning model that falls into a loop writes the same few lines until its
 * output cap or its window stops it. On a large window that is an hour of the
 * only run slot spent on nothing, and in a council every member after it
 * waits. Seen on a 27B: "If they say it's due to X, ask for X." with a new
 * word each line, for 60,000 tokens, until it was skipped by hand.
 *
 * Measured by compression. Every 4,000 characters of reasoning, the last
 * 16,000 are gzipped. A loop on one sentence shrinks to about 1% of its size,
 * and one that swaps a word per line to about 11%; reasoning that is going
 * somewhere stays around 20% or more. So below 6% stops at once, and below 15%
 * stops once it has stayed there for 32,000 characters. The wait is because
 * real reasoning can dip: of 149 long answers that finished on their own in a
 * bench of local models, one spent 12,000 characters under 15% (down to 10.8%)
 * and still went on to a full score. Replayed through these numbers, every loop
 * in that bench was caught and none of the 149 was touched.
 *
 * Reasoning only, on purpose. An ANSWER can be legitimately repetitive - two
 * hundred interface stanzas, a long table - and compresses just as well as a
 * loop does. Repetitive reasoning is never the point, every loop observed so
 * far was in the reasoning, and a reply looping in its answer is on screen
 * where Stop can reach it.
 */
export const LOOP = {
  min: 20_000,  // characters of reasoning before the first look
  every: 4_000, // characters between looks
  tail: 16_000, // how much of the end each look compresses
  fast: 0.06,   // below this, stop at once
  slow: 0.15,   // below this ...
  hold: 32_000, // ... for this many characters, stop
};

/** Compressed size over raw size of the end of `text`; 1 when too short to judge. */
export function squeeze(text: string): number {
  const tail = Buffer.from(text.slice(-LOOP.tail));
  return tail.length >= LOOP.tail / 2 ? gzipSync(tail).length / tail.length : 1;
}

const OPEN = '<think>';
const CLOSE = '</think>';

/**
 * A watcher for one reply. Feed it every delta as it streams; it answers true
 * once the reply's reasoning is repeating itself, and keeps answering true.
 *
 * Reasoning is whatever sits between <think> and </think> - the shape every
 * provider's stream is normalised to (see makeThinkNormalizer), and the shape
 * an older template writes inline itself. A second reasoning block starts the
 * count again.
 */
export function loopWatch(): (delta: string) => boolean {
  let text = '';
  let start = -1;    // where the open reasoning block's text begins; -1 outside one
  let scanned = 0;   // how far the search for tags has got
  let nextLook = LOOP.min;
  let lowSince: number | null = null;
  let looping = false;
  return (delta) => {
    if (looping) return true;
    text += delta;
    // Back up by a tag's length less one, so a tag split across two deltas is
    // still found once its second half arrives.
    for (;;) {
      if (start < 0) {
        const i = text.indexOf(OPEN, Math.max(0, scanned - (OPEN.length - 1)));
        if (i < 0) break;
        start = i + OPEN.length;
        scanned = start;
        nextLook = LOOP.min;
        lowSince = null;
      } else {
        const j = text.indexOf(CLOSE, Math.max(start, scanned - (CLOSE.length - 1)));
        if (j < 0) break;
        start = -1;
        scanned = j + CLOSE.length;
      }
    }
    scanned = text.length;
    if (start < 0) return false;
    const written = text.length - start;
    if (written < nextLook) return false;
    nextLook = written + LOOP.every;
    const ratio = squeeze(text.slice(Math.max(start, text.length - LOOP.tail)));
    lowSince = ratio < LOOP.slow ? (lowSince ?? written) : null;
    looping = ratio < LOOP.fast || (lowSince !== null && written - lowSince >= LOOP.hold);
    return looping;
  };
}
