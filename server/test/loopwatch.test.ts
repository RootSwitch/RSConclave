/*
 * The loop stop's measure. The numbers come from a bench of local models (see
 * loopwatch.ts); these tests pin the behaviour around them - what stops, how
 * soon, and what must never stop - so a later tweak to a constant shows what
 * it moved.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LOOP, loopWatch, squeeze } from '../loopwatch.ts';
import { renderResponses } from '../council.ts';
import { councilToFiles, sessionToMarkdown } from '../exportMd.ts';
import { incompleteNote, isFinishedTurn } from '../text.ts';
import type { CouncilConfig, Session, TranscriptEntry } from '../types.ts';

const README = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const CHANGELOG = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
const WORDS = [...new Set(README.toLowerCase().match(/[a-z]{4,}/g) ?? [])];

/** The loop that prompted all this: one sentence, a different real word each line. */
function wordSwapLoop(chars: number): string {
  let s = '';
  for (let i = 0; s.length < chars; i++) {
    const w = WORDS[i % WORDS.length];
    s += `\n\nNeed maybe include "If they say it's due to ${w}, ask for ${w}." Good.`;
  }
  return s.slice(0, chars);
}

function tightLoop(chars: number): string {
  const s = 'I need to handle the 32-bit arithmetic carefully. ';
  return s.repeat(Math.ceil(chars / s.length)).slice(0, chars);
}

/**
 * Stream `text` into a fresh watcher in `size`-character deltas. Returns how
 * many characters had gone in when it first said "looping", or null.
 */
function feed(text: string, size = 7): number | null {
  const watch = loopWatch();
  for (let i = 0; i < text.length; i += size) {
    if (watch(text.slice(i, i + size))) return i + size;
  }
  return null;
}

test('squeeze: a tight loop shrinks far below the fast threshold, prose stays above the slow one', () => {
  assert.ok(squeeze(tightLoop(20_000)) < LOOP.fast);
  assert.ok(squeeze(CHANGELOG.slice(0, 20_000)) > LOOP.slow);
  // The word-swap loop is the hard case: under the slow line, over the fast one.
  const r = squeeze(wordSwapLoop(20_000));
  assert.ok(r > LOOP.fast && r < LOOP.slow, `word-swap loop squeezed to ${r}`);
});

test('squeeze: too little text to judge is never a loop', () => {
  assert.equal(squeeze('ab'.repeat(100)), 1);
});

test('a tight loop in the reasoning stops at the first look', () => {
  const at = feed('<think>' + tightLoop(100_000));
  assert.ok(at !== null);
  assert.ok(at! >= LOOP.min && at! < LOOP.min + 100, `stopped at ${at}`);
});

test('a word-swap loop stops only once it has stayed low for the hold', () => {
  const at = feed('<think>' + wordSwapLoop(200_000));
  assert.ok(at !== null, 'never stopped');
  // First look is at LOOP.min; it has to stay under the slow line from there
  // for LOOP.hold more characters.
  assert.ok(at! >= LOOP.min + LOOP.hold, `stopped too soon, at ${at}`);
  assert.ok(at! < LOOP.min + LOOP.hold + LOOP.every + 100, `stopped late, at ${at}`);
});

test('ordinary reasoning is never stopped, however long', () => {
  assert.equal(feed('<think>' + CHANGELOG), null);
});

test('a dip that recovers inside the hold is not stopped', () => {
  // Prose, 20,000 characters of loop (shorter than the hold), prose again -
  // the shape of the one bench answer that dipped and still scored full marks.
  const text = '<think>' + CHANGELOG.slice(0, 30_000) + wordSwapLoop(20_000) + CHANGELOG.slice(30_000, 90_000);
  assert.equal(feed(text), null);
});

test('repetition in the ANSWER is left alone - it may be two hundred config stanzas', () => {
  let stanzas = '';
  for (let i = 1; stanzas.length < 120_000; i++) {
    stanzas += `interface GigabitEthernet1/0/${i}\n description access port ${i}\n switchport mode access\n switchport access vlan 10\n!\n`;
  }
  assert.ok(squeeze(stanzas) < LOOP.fast, 'the stanzas should look like a loop to the measure');
  assert.equal(feed('<think>Short reasoning.</think>\n' + stanzas), null);
  assert.equal(feed(stanzas), null, 'a model that does not reason at all');
});

test('a tag split across two deltas is still found', () => {
  assert.notEqual(feed('<think>' + tightLoop(60_000), 3), null);
  const watch = loopWatch();
  assert.equal(watch('<thi'), false);
  assert.equal(watch('nk>'), false);
  let fired = false;
  for (let i = 0; i < 60 && !fired; i++) fired = watch(tightLoop(1_000));
  assert.equal(fired, true);
});

test('a second reasoning block starts the count again', () => {
  // A finished block, a short answer, then a second block that loops: the
  // first look into the second block comes LOOP.min characters into it.
  const first = '<think>' + CHANGELOG.slice(0, 40_000) + '</think>\nA short answer.\n<think>';
  const at = feed(first + tightLoop(60_000));
  assert.ok(at !== null);
  assert.ok(at! >= first.length + LOOP.min, `stopped at ${at}, second block began at ${first.length}`);
});

test('once it has said looping it keeps saying so', () => {
  const watch = loopWatch();
  watch('<think>' + tightLoop(LOOP.min + 10));
  assert.equal(watch('anything at all'), true);
});

/* ---- what a looping entry means everywhere else ---- */

const looping = (partial: Partial<TranscriptEntry> = {}): TranscriptEntry => ({
  id: 'e2', ts: '', kind: 'participant', speaker: 'm-loop', model: 'm-loop', memberIndex: 1,
  text: '<think>' + wordSwapLoop(3_000) + '</think>', error: 'looping', ...partial,
});

test('a looping entry is not a finished turn, and is labelled as stopped', () => {
  assert.equal(isFinishedTurn(looping({ text: '<think>x</think>Some answer' })), false);
  assert.match(incompleteNote(looping()), /REPEATING ITSELF/);
});

test('the consolidator is told a looping member was stopped, and is not handed its text', () => {
  const config = {
    members: [{ endpointId: 'e', model: 'm-ok' }, { endpointId: 'e', model: 'm-loop' }],
    consolidator: { endpointId: 'e', model: 'm-ok' },
  } as unknown as CouncilConfig;
  const entries: TranscriptEntry[] = [
    { id: 'e1', ts: '', kind: 'participant', speaker: 'm-ok', model: 'm-ok', memberIndex: 0, text: 'A real answer.' },
    looping(),
  ];
  const out = renderResponses(config, entries);
  assert.match(out, /RESPONSE FROM: m-loop ===\n\(stopped - it had started repeating itself/);
  assert.doesNotMatch(out, /ask for/);
  // Not mistaken for a member that spent its budget reasoning.
  assert.doesNotMatch(out, /whole output budget/);
});

test('exports say a member was stopped for looping, or skipped, rather than "hit its output limit"', () => {
  const session = {
    id: 's1', mode: 'council', title: 'T', createdAt: '', updatedAt: '', status: 'done',
    config: { members: [{ model: 'm-loop' }, { model: 'm-skip' }], consolidator: { model: 'm-ok' } },
    entries: [
      { id: 'u', ts: '', kind: 'user', speaker: 'User', text: 'Q' },
      looping(),
      { id: 'e3', ts: '', kind: 'participant', speaker: 'm-skip', model: 'm-skip', memberIndex: 1, text: '<think>long thought</think>', error: 'skipped' },
    ],
  } as unknown as Session;
  const [loopFile, skipFile] = councilToFiles(session, { reasoning: false });
  assert.match(loopFile.text, /stopped because it had started repeating itself/);
  assert.match(loopFile.text, /nothing but reasoning - it was stopped when its reasoning started repeating itself/);
  assert.match(skipFile.text, /nothing but reasoning - it was skipped before it wrote an answer/);
  assert.doesNotMatch(loopFile.text + skipFile.text, /output limit/);
  const md = sessionToMarkdown(session);
  assert.match(md, /stopped because it had started repeating itself/);
  assert.match(md, /skipped part-way/);
});
