import { test } from 'node:test';
import assert from 'node:assert/strict';
import { councilToFiles, sessionToMarkdown } from '../exportMd.ts';
import type { Session, TranscriptEntry } from '../types.ts';

function entry(partial: Partial<TranscriptEntry>): TranscriptEntry {
  return { id: 'x', ts: '', kind: 'participant', speaker: 'sage:30b', text: '', ...partial };
}

function chatSession(entries: TranscriptEntry[]): Session {
  return {
    id: 's1',
    mode: 'chat',
    title: 'A chat',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'done',
    config: { endpointId: 'e', model: 'sage:30b' },
    entries,
  } as Session;
}

test('export: an unbalanced code fence is closed', () => {
  // Left open, the fence swallows every later turn into one code block.
  const md = sessionToMarkdown(chatSession([
    entry({ text: 'Here is the code:\n```js\nconst x = 1;' }),
    entry({ kind: 'user', speaker: 'You', text: 'thanks' }),
  ]));
  const fences = md.match(/^[ \t]*```/gm) ?? [];
  assert.equal(fences.length % 2, 0, 'fences must be balanced');
  assert.match(md, /thanks/);
});

test('export: a balanced fence is left alone', () => {
  const md = sessionToMarkdown(chatSession([entry({ text: '```js\nconst x = 1;\n```' })]));
  assert.equal((md.match(/^[ \t]*```/gm) ?? []).length, 2);
});

test('export: reasoning becomes a visible blockquote, not invisible HTML', () => {
  const md = sessionToMarkdown(chatSession([
    entry({ text: '<think>weighing it up\nsecond line</think>The answer is 4.' }),
  ]));
  assert.doesNotMatch(md, /<think>/, 'a markdown renderer hides unknown tags entirely');
  assert.match(md, /> \*\*reasoning\*\*/);
  assert.match(md, /> weighing it up/);
  assert.match(md, /> second line/);
  assert.match(md, /The answer is 4\./);
});

test('export: an unclosed think block still exports as reasoning', () => {
  const md = sessionToMarkdown(chatSession([entry({ text: 'Lead.<think>cut off mid-thought' })]));
  assert.doesNotMatch(md, /<think>/);
  assert.match(md, /> cut off mid-thought/);
  assert.match(md, /Lead\./);
});

test('export: a user writing the tag literally keeps it', () => {
  // Their words are not reasoning output, and mangling them loses the question.
  const md = sessionToMarkdown(chatSession([
    entry({ kind: 'user', speaker: 'You', text: 'what does <think> do?' }),
  ]));
  assert.match(md, /what does <think> do\?/);
});

test('export: a cancelled turn is marked as incomplete', () => {
  const md = sessionToMarkdown(chatSession([
    entry({ text: 'half an ans', error: 'cancelled' }),
  ]));
  assert.match(md, /stopped part-way/);
});

test('export: an errored turn reports its error', () => {
  const md = sessionToMarkdown(chatSession([
    entry({ kind: 'error', text: '', error: 'Cannot reach box' }),
  ]));
  assert.match(md, /⚠ error: Cannot reach box/);
});

test('export: header carries mode, status and tags', () => {
  const s = chatSession([entry({ text: 'hi' })]);
  s.tags = ['keep', 'later'];
  const md = sessionToMarkdown(s);
  assert.match(md, /^# A chat/m);
  assert.match(md, /- Mode: chat/);
  assert.match(md, /- Status: done/);
  assert.match(md, /- Tags: keep, later/);
});

test('export: a chat with a persona carries the full system prompt, memory included', () => {
  // The transcript alone showed a model that plainly knew things with no
  // trace of how it knew them - the persona and memory layers never reached
  // the export, only the free-text field did.
  const s = chatSession([entry({ kind: 'user', speaker: 'You', text: 'hi' })]);
  const config = s.config as { personaId?: string; systemPrompt?: string };
  config.personaId = 'p1';
  config.systemPrompt = 'Session-only instructions.';
  const personas = [{
    id: 'p1', name: 'Archivist', systemPrompt: 'You keep records.',
    memories: [{ id: 'm', at: '2026-08-20T00:00:00Z', text: 'The user prefers terse answers.' }],
  }];
  const md = sessionToMarkdown(s, personas);
  assert.ok(md.includes('## System prompt'));
  assert.ok(md.includes('You keep records.'));
  assert.ok(md.includes('[2026-08-20] The user prefers terse answers.'));
  assert.ok(md.includes('Session-only instructions.'));
  // Honest about what the section is: the prompt as it renders NOW, which for
  // an evolving memory is not necessarily what every earlier turn was sent.
  assert.match(md, /memories evolve/);
});

test('export: without a persona the system prompt section is unchanged', () => {
  const s = chatSession([entry({ text: 'hi' })]);
  (s.config as { systemPrompt?: string }).systemPrompt = 'Only this.';
  const md = sessionToMarkdown(s);
  assert.ok(md.includes('## System prompt'));
  assert.ok(md.includes('Only this.'));
  assert.ok(!md.includes('memories evolve'), 'no caveat when nothing evolves');
});

function councilSession(entries: TranscriptEntry[]): Session {
  return {
    id: 'c1',
    mode: 'council',
    title: 'A council',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'done',
    config: {
      prompt: 'review this',
      members: [{ endpointId: 'e', model: 'alpha:7b' }, { endpointId: 'e', model: 'beta:9b' }],
      consolidator: { endpointId: 'e', model: 'judge:12b', template: '{{RESPONSES}}' },
      skipConsolidation: true,
    },
    entries,
  } as Session;
}

test('export: a council with no consolidation does not name a consolidator', () => {
  /*
   * The consolidator is recorded even when consolidation is switched off, so
   * the header used to announce a synthesis that was never written. On a long
   * export the reader then scrolls to the end looking for it and finds the
   * last member's answer sitting exactly where a synthesis would be - which is
   * how one gets read as the other. Reported from a real 232 KB review.
   */
  const md = sessionToMarkdown(councilSession([
    entry({ kind: 'user', speaker: 'You', text: 'review this' }),
    entry({ speaker: 'alpha:7b', text: 'alpha says' }),
    entry({ speaker: 'beta:9b', text: 'beta says, and ends with a Summary heading' }),
  ]));
  assert.ok(!/Consolidator: judge:12b/.test(md), md.slice(0, 400));
  assert.match(md, /Consolidator: none/);
  assert.match(md, /there is no synthesis/);
  // The members are still listed - only the claim of a synthesis is dropped.
  assert.match(md, /Members: alpha:7b, beta:9b/);
});

test('export: a council that DID consolidate still names its consolidator', () => {
  const s = councilSession([
    entry({ kind: 'user', speaker: 'You', text: 'review this' }),
    entry({ speaker: 'alpha:7b', text: 'alpha says' }),
    entry({ kind: 'consolidation', speaker: 'judge:12b', text: 'the synthesis' }),
  ]);
  const md = sessionToMarkdown(s);
  assert.match(md, /Consolidator: judge:12b/);
  assert.ok(!/Consolidator: none/.test(md));
  // And the section itself stays findable by name.
  assert.match(md, /### Consolidation - judge:12b/);
});

test('export: a turn that is all reasoning explains itself when reasoning is dropped', () => {
  /*
   * A thinking model that hits its output cap mid-<think> produces an entry
   * with no answer at all. Exported with reasoning off, that was a file with
   * an empty Answer section and nothing to explain it - indistinguishable from
   * a model that simply said nothing. Found on a real 2-seat council run with
   * maxTokens 120.
   */
  const s = councilSession([
    entry({ kind: 'user', speaker: 'You', text: 'why?' }),
    entry({ speaker: 'alpha:7b', text: '<think>still deliberating when the cap hit</think>', truncated: true }),
  ]);
  const [file] = councilToFiles(s, { reasoning: false });
  assert.match(file.text, /hit its output limit before writing an answer/);
  assert.match(file.text, /Re-export with reasoning included/);
  assert.match(file.text, /stopped at its output limit/);

  // With reasoning kept, the reasoning itself is the explanation.
  const [withR] = councilToFiles(s, { reasoning: true });
  assert.match(withR.text, /still deliberating when the cap hit/);
  assert.ok(!/Re-export with reasoning included/.test(withR.text));
});

test('export: per-answer files carry the prompt and disambiguate a repeated model', () => {
  const s = councilSession([
    entry({ kind: 'user', speaker: 'You', text: 'the question' }),
    entry({ speaker: 'alpha:7b', model: 'alpha:7b', text: 'first seat' }),
    entry({ speaker: 'alpha:7b', model: 'alpha:7b', text: 'second seat, same model' }),
  ]);
  const files = councilToFiles(s);
  assert.deepEqual(files.map((f) => f.name), ['01-alpha-7b.md', '02-alpha-7b-2.md']);
  // Every file stands alone: an answer without its question cannot be checked.
  for (const f of files) assert.match(f.text, /## Prompt\n\nthe question/);
});

test('export: prompt: false leaves out what was asked, and only that', () => {
  const s = councilSession([
    entry({ kind: 'user', speaker: 'You', text: 'the question' }),
    entry({ speaker: 'alpha:7b', model: 'alpha:7b', text: '<think>mulling</think>the answer' }),
    entry({ kind: 'user', speaker: 'You', text: 'a follow-up' }),
    entry({ speaker: 'alpha:7b', model: 'alpha:7b', text: 'second answer' }),
  ]);
  const md = sessionToMarkdown(s, [], { prompt: false });
  assert.ok(!/the question|a follow-up/.test(md), 'no user turn survives');
  assert.match(md, /the answer/);
  assert.match(md, /second answer/);
  assert.match(md, /mulling/, 'reasoning is a separate choice');
  for (const f of councilToFiles(s, { prompt: false })) {
    assert.ok(!/## Prompt/.test(f.text), f.text);
    assert.match(f.text, /## Answer/);
  }
  // Left unsaid, the prompt stays - as it always has.
  assert.match(sessionToMarkdown(s), /the question/);
});

test('export: the host a turn ran on stays out of it', () => {
  // An export is what gets shared, or fed to another model. Neither needs the
  // names of your machines.
  const session = chatSession([
    entry({ kind: 'user', speaker: 'You', text: 'hello' }),
    entry({ model: 'sage:30b', host: 'workshop-box', text: 'Hi.' }),
  ]);
  assert.doesNotMatch(sessionToMarkdown(session), /workshop-box/);
  const council = { ...session, mode: 'council' } as Session;
  assert.doesNotMatch(JSON.stringify(councilToFiles(council)), /workshop-box/);
});

test('export: a synthesis written without model names can still be read', () => {
  // It says "Response B", so every export of it has to say who that was.
  const session = {
    ...chatSession([
      entry({ kind: 'user', speaker: 'User', text: 'Pick.' }),
      entry({ speaker: 'sage:30b', model: 'sage:30b', memberIndex: 0, text: 'Tabs.' }),
      entry({ speaker: 'jester:7b', model: 'jester:7b', memberIndex: 1, text: 'Spaces.' }),
      entry({ kind: 'consolidation', speaker: 'judge:12b', model: 'judge:12b', memberIndex: -1, text: 'Response B.', namesHidden: true }),
    ]),
    mode: 'council',
    config: {
      prompt: 'Pick.', hideModelNames: true,
      members: [{ endpointId: 'e', model: 'sage:30b' }, { endpointId: 'e', model: 'jester:7b' }],
      consolidator: { endpointId: 'e', model: 'judge:12b', template: '' },
    },
  } as Session;
  const md = sessionToMarkdown(session);
  assert.match(md, /^### Response A - sage:30b$/m);
  assert.match(md, /^### Response B - jester:7b$/m);
  assert.match(md, /^### Consolidation - judge:12b \(not told the model names\)$/m);
  // One file per answer is read without the others, so each carries the key.
  const files = councilToFiles(session).map((f) => f.text);
  assert.match(files[1], /^- In the consolidation: Response B$/m);
  assert.match(files[2], /^- Not told the model names: Response A is sage:30b, Response B is jester:7b$/m);
});
