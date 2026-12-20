// Rough token estimation (~4 chars/token) for context budgeting.
import { withImageLegend } from './images.ts';
import type { ChatMessage, ImageRef } from './types.ts';

export function estimate(text: string): number {
  return Math.ceil(text.length / 4);
}

/*
 * What an image costs. Every model has its own rule, and Ollama reports the
 * figure only after the turn, so this takes the dearest of the three measured:
 *
 *                 640x400   1280x800   2048x1152   2048x2048
 *   Gemma 4 12B       106        275         266         258
 *   Inkling 2 26B     163        643         969       1,027
 *   Qwen4 56B         242      1,002       2,076       2,118
 *
 * Qwen charges one token per 32-pixel square and shrinks anything past about
 * 2,100 of them; the other two charge less. Too high costs a warning that was
 * not needed. Too low costs the front of the prompt, silently.
 *
 * The browser has its own copy in public/images.js. If one changes, change both.
 */
const IMAGE_TOKEN_CEILING = 2100;

export function imageTokens(image: Pick<ImageRef, 'width' | 'height'>): number {
  return Math.min(IMAGE_TOKEN_CEILING, Math.ceil(image.width / 32) * Math.ceil(image.height / 32));
}

export function estimateMessages(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimate(withImageLegend(m.content, m.images)) + 4; // small per-message overhead
    for (const image of m.images ?? []) total += imageTokens(image);
  }
  return total;
}

export const OLLAMA_DEFAULT_NUM_CTX = 4096; // server default when the Modelfile sets nothing

/** Uncapped: >100 means Ollama will silently truncate from the front. */
export function contextPct(messages: ChatMessage[], numCtx: number | undefined): number {
  const ctx = numCtx && numCtx > 0 ? numCtx : OLLAMA_DEFAULT_NUM_CTX;
  return Math.round((estimateMessages(messages) / ctx) * 100);
}
