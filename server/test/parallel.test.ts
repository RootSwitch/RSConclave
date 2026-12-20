// A council across several boxes, run through the engine against stand-ins for
// Ollama. Each stand-in answers only when the test says so, which is what makes
// "at the same time" something to check rather than something to time.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { boxOf, seatPosition, seatsByBox } from '../council.ts';
import type { CouncilConfig, Session, TranscriptEntry } from '../types.ts';

// See images.test.ts: set before anything loads store.ts, and checked.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsconclave-parallel-'));
process.env.RSCONCLAVE_DATA = dataDir;
const store = await import('../store.ts');
assert.equal(store.DATA_DIR, dataDir);
const engine = await import('../engine.ts');

const ep = (baseUrl: string) => ({ baseUrl });

test('two ports on one machine are one box, and a name is not compared with an IP', () => {
  assert.equal(boxOf(ep('http://10.0.0.5:11434')), boxOf(ep('http://10.0.0.5:8080')));
  assert.equal(boxOf(ep('http://Workshop-Box:11434')), boxOf(ep('http://workshop-box:1234/v1')));
  assert.equal(boxOf(ep('http://localhost:11434')), boxOf(ep('http://127.0.0.1:1234')));
  assert.equal(boxOf(ep('http://[::1]:11434')), boxOf(ep('http://localhost')));
  assert.notEqual(boxOf(ep('http://10.0.0.5:11434')), boxOf(ep('http://10.0.0.6:11434')));
  assert.equal(boxOf(ep('not an address')), 'not an address');
});

test('seats queue up per box, in seat order, or in one line when told to', () => {
  assert.deepEqual(seatsByBox(['a', 'b', 'a', 'c', 'b']), [[0, 2], [1, 4], [3]]);
  assert.deepEqual(seatsByBox(['a', 'b', 'a', 'c', 'b'], true), [[0, 1, 2, 3, 4]]);
  assert.deepEqual(seatsByBox(['a', 'a']), [[0, 1]]);
});

test('an answer is filed by seat within its own round', () => {
  const e = (kind: TranscriptEntry['kind'], memberIndex?: number): TranscriptEntry =>
    ({ id: `${kind}${memberIndex}`, ts: '', kind, speaker: '', text: '', memberIndex });
  const first = [e('user'), e('participant', 0), e('participant', 1), e('participant', 2), e('consolidation', -1)];
  assert.equal(seatPosition([e('user')], 1), 1);
  assert.equal(seatPosition([e('user'), e('participant', 2)], 1), 1);
  assert.equal(seatPosition([e('user'), e('participant', 0)], 1), 2);
  // A later round never files an answer among the ones before it.
  assert.equal(seatPosition([...first, e('user')], 0), 6);
  assert.equal(seatPosition([...first, e('user'), e('error', 2)], 0), 6);
});

/* ---------- through the engine ---------- */

interface Asked { model: string; prompt: string; say(text: string): void; finish(): void; gone: boolean }

/** A box that holds every request open until the test finishes it. */
async function box(host: string) {
  const asked: Asked[] = [];
  let most = 0; // requests open at once, which one card must never see above 1
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url === '/api/show') { res.end(JSON.stringify({ capabilities: ['completion'], parameters: 'num_ctx 8192' })); return; }
    const body = JSON.parse(raw);
    const send = (o: object) => res.write(JSON.stringify(o) + '\n');
    const call: Asked = {
      model: body.model,
      prompt: body.messages.at(-1).content,
      say: (text) => send({ message: { content: text }, done: false }),
      finish: () => { send({ message: { content: '' }, done: true, done_reason: 'stop', eval_count: 2 }); res.end(); },
      gone: false,
    };
    res.on('close', () => { call.gone = true; });
    asked.push(call);
    most = Math.max(most, asked.filter((c) => !c.gone).length);
    res.flushHeaders();
  });
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, host, ok); });
  return { server, asked, most: () => most, url: `http://${host}:${(server.address() as AddressInfo).port}` };
}

// 127.0.0.2 is another machine as far as the app can tell. macOS does not
// answer on it unless it is added by hand, so there the rest is skipped.
const left = await box('127.0.0.1');
const right = await box('127.0.0.2').catch(() => null);
const boxes = [left, right].filter((b) => b !== null);
after(() => {
  for (const b of boxes) { b.server.closeAllConnections(); b.server.close(); }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
const skip = right ? false : 'this machine does not answer on 127.0.0.2';

store.save('config', { endpoints: [
  { id: 'l', name: 'workshop-box', baseUrl: left.url, kind: 'ollama' },
  ...(right ? [{ id: 'r', name: 'attic-box', baseUrl: right.url, kind: 'ollama' }] : []),
  { id: 'down', name: 'cellar-box', baseUrl: 'http://127.0.0.3:9', kind: 'ollama' },
] });

async function until<T>(what: string, ready: () => T | undefined | false): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const got = ready();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const council = (seats: string[], over: Partial<CouncilConfig> = {}): CouncilConfig => ({
  prompt: 'Why is the sky blue?',
  members: seats.map((s) => ({ endpointId: s.split(' ')[0], model: s.split(' ')[1] })),
  consolidator: { endpointId: 'l', model: 'judge', template: '{{RESPONSES}}' },
  ...over,
});
const open = (b: { asked: Asked[] }, model: string) =>
  until(`${model} to be asked`, () => b.asked.find((c) => c.model === model && !c.gone));
const answer = async (b: { asked: Asked[] }, model: string, text: string) => {
  const call = await open(b, model);
  call.say(text);
  call.finish();
};
const done = (user: string) => until('the run to end', () => engine.getState(user).phase === 'done');
const entries = (user: string, id: string) => store.loadSession<Session>(user, id)!.entries;
const told = (es: TranscriptEntry[]) => es.map((e) => e.error ? `${e.model}: ${e.error}` : `${e.model ?? e.kind}: ${e.text}`);
const forget = () => { for (const b of boxes) b.asked.length = 0; };

test('two boxes answer at once, each one member at a time, and the transcript reads in seat order', { skip }, async () => {
  forget();
  const id = engine.startCouncil('ann', council(['l one', 'r two', 'l three', 'r four']));
  const [one, two] = await Promise.all([open(left, 'one'), open(right!, 'two')]);
  one.say('1 ');
  two.say('2 ');
  const st = await until('both to be writing', () => {
    const s = engine.getState('ann');
    return s.turns?.length === 2 && s.turns.every((t) => t.chars === 2) && s;
  });
  assert.deepEqual(st.turns!.map((t) => `${t.speaker} on ${t.host}`), ['one on workshop-box', 'two on attic-box']);
  assert.ok(st.turns!.every((t) => t.contextWindow === 8192));

  // The second box finishes everything it has while the first is on its first.
  two.finish();
  await answer(right!, 'four', '4');
  await until('the second box to go quiet', () => engine.getState('ann').turns?.length === 1);
  assert.equal(left.asked.length, 1, 'the first box is not handed a second model');
  assert.deepEqual(entries('ann', id).map((e) => e.model ?? e.kind), ['user', 'one', 'two', 'four']);

  one.finish();
  const three = await open(left, 'three');
  assert.deepEqual(entries('ann', id).map((e) => e.model ?? e.kind), ['user', 'one', 'two', 'three', 'four']);
  assert.ok(!left.asked.some((c) => c.model === 'judge'), 'the consolidator waits for every answer');
  three.say('3');
  three.finish();

  const judge = await open(left, 'judge');
  assert.deepEqual(judge.prompt.match(/RESPONSE FROM: \w+/g), ['one', 'two', 'three', 'four'].map((m) => `RESPONSE FROM: ${m}`));
  judge.say('agreed');
  judge.finish();
  await done('ann');
  assert.deepEqual(told(entries('ann', id)), ['user: Why is the sky blue?', 'one: 1 ', 'two: 2 ', 'three: 3', 'four: 4', 'judge: agreed']);
  assert.equal(engine.getState('ann').turns, undefined);

  // A follow-up round runs the same way, each member with its own history only.
  forget();
  engine.councilFollowup('ann', id, 'And at sunset?');
  await answer(right!, 'two', '2b');
  await answer(right!, 'four', '4b');
  await answer(left, 'one', '1b');
  await answer(left, 'three', '3b');
  await answer(left, 'judge', 'still');
  await done('ann');
  assert.deepEqual(told(entries('ann', id)).slice(6),
    ['user: And at sunset?', 'one: 1b', 'two: 2b', 'three: 3b', 'four: 4b', 'judge: still']);
  assert.equal(left.most(), 1);
  assert.equal(right!.most(), 1);
});

test('told to go one at a time, a second box waits its turn', { skip }, async () => {
  forget();
  engine.startCouncil('ben', council(['l one', 'r two'], { oneAtATime: true, skipConsolidation: true }));
  const one = await open(left, 'one');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(right!.asked.length, 0);
  one.say('1');
  one.finish();
  await answer(right!, 'two', '2');
  await done('ben');
});

test('Skip gives up on one answer and leaves the other box alone', { skip }, async () => {
  forget();
  const id = engine.startCouncil('cat', council(['l one', 'l three', 'r two'], { skipConsolidation: true }));
  await open(left, 'one');
  const two = await open(right!, 'two');
  const turns = engine.getState('cat').turns!;
  assert.throws(() => engine.skipMember('cat'), /say which one/);
  engine.skipMember('cat', turns.find((t) => t.speaker === 'one')!.entryId);
  await open(left, 'three');
  assert.deepEqual(engine.getState('cat').turns!.map((t) => t.speaker), ['three', 'two'], 'in seat order, whoever started first');
  await answer(left, 'three', '3');
  assert.equal(two.gone, false);
  // Already over, so there is nothing to give up on and nothing to complain about.
  engine.skipMember('cat', turns.find((t) => t.speaker === 'one')!.entryId);
  two.say('2');
  two.finish();
  await done('cat');
  assert.deepEqual(told(entries('cat', id)).slice(1), ['one: skipped', 'three: 3', 'two: 2']);
});

test('Cancel stops every box and nothing after it starts', { skip }, async () => {
  forget();
  const id = engine.startCouncil('dan', council(['l one', 'r two', 'l three', 'r four']));
  const calls = [await open(left, 'one'), await open(right!, 'two')];
  calls[0].say('half');
  await until('it to arrive', () => engine.getState('dan').turns?.[0].chars);
  engine.cancelGeneration('dan');
  await done('dan');
  await until('both to hang up', () => calls.every((c) => c.gone));
  assert.deepEqual(told(entries('dan', id)).slice(1), ['one: cancelled', 'two: cancelled']);
  assert.equal(entries('dan', id)[1].text, 'half');
  assert.equal(store.loadSession<Session>('dan', id)!.status, 'stopped');
  assert.equal(left.asked.length + right!.asked.length, 2);
});

test('Stop hangs up on every box, keeps what was written, and frees the app', { skip }, async () => {
  forget();
  const id = engine.startCouncil('eve', council(['l one', 'r two', 'l three']));
  const calls = [await open(left, 'one'), await open(right!, 'two')];
  calls[0].say('first half');
  calls[1].say('second half');
  await until('both to arrive', () => engine.getState('eve').turns?.every((t) => t.chars));
  engine.stopRun('eve');
  assert.equal(engine.getState('eve').phase, 'idle');
  await until('both to hang up', () => calls.every((c) => c.gone));
  await until('both to be saved', () => entries('eve', id).filter((e) => e.error === 'cancelled').length === 2);
  assert.deepEqual(entries('eve', id).slice(1).map((e) => e.text), ['first half', 'second half']);
  assert.equal(left.asked.length, 1);
});

test('a box that is down costs its own members and nobody else', { skip }, async () => {
  forget();
  const id = engine.startCouncil('fay', council(['down one', 'l two', 'down three'], { skipConsolidation: true }));
  await answer(left, 'two', '2');
  await done('fay');
  const [, one, two, three] = entries('fay', id);
  assert.deepEqual([one.kind, two.kind, three.kind], ['error', 'participant', 'error']);
  assert.equal(two.text, '2');
});

test('an endpoint that was deleted is said before any member is asked', { skip }, async () => {
  forget();
  const id = engine.startCouncil('gus', council(['l one', 'gone two'], {}));
  // Falls back to the first member's endpoint, as every mode does.
  await answer(left, 'one', '1');
  await answer(left, 'two', '2');
  await answer(left, 'judge', 'ok');
  await done('gus');
  assert.equal(entries('gus', id).length, 4);

  forget();
  const first = engine.startCouncil('gus', council(['gone one', 'r two'], {}));
  await done('gus');
  assert.match(engine.getState('gus').lastError ?? '', /no longer exists/);
  assert.equal(right!.asked.length, 0);
  assert.equal(entries('gus', first).length, 1);
});
