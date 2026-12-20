import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { deflateSync, crc32 } from 'node:zlib';
import { canSee, IMAGE_PARTS, imageLegend, imageNote, MAX_IMAGES, MAX_IMAGE_BYTES, parseImages, sniffImage } from '../images.ts';
import { estimateMessages, imageTokens } from '../tokens.ts';
import { buildChatMessages } from '../chat.ts';
import { buildMemberHistory, joinedPrompts, memberChat } from '../council.ts';
import { renderSourceText, renderTranscriptText } from '../text.ts';
import { toOllamaMessages, toOpenAiMessages } from '../providers.ts';
import { councilImages, councilToFiles, sessionToMarkdown } from '../exportMd.ts';
import { readMessageBody } from '../router.ts';
import type { CouncilConfig, ImageRef, Session, TranscriptEntry } from '../types.ts';

// store.ts reads this once, as it loads, so it is set before the engine and the
// store are imported. Nothing here may touch a real data folder.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsconclave-images-'));
process.env.RSCONCLAVE_DATA = dataDir;
const store = await import('../store.ts');
// Checked rather than trusted. Static imports run before the line above that
// sets the folder, so one that came to load store.ts would win, and everything
// below would be written into the real one.
assert.equal(store.DATA_DIR, dataDir);
const engine = await import('../engine.ts');

/** A real PNG of any size: one flat color. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // bits a channel
  head[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height, 0x55))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The opening of a JPEG: an EXIF segment, then the frame that states the size. */
function jpegHead(width: number, height: number): Buffer {
  const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x10]), Buffer.alloc(14, 0x20)]);
  const frame = Buffer.from([0xff, 0xc0, 0x00, 0x11, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), exif, frame, Buffer.alloc(16)]);
}

const ref = (over: Partial<ImageRef> = {}): ImageRef =>
  ({ id: 'img-1', type: 'image/png', name: 'payslip march.png', width: 640, height: 400, bytes: 1234, ...over });

function entry(partial: Partial<TranscriptEntry>): TranscriptEntry {
  return { id: Math.random().toString(36).slice(2), ts: '', kind: 'participant', speaker: '?', text: '', ...partial };
}

test('an image is what its bytes say, not what it is called', () => {
  assert.deepEqual(sniffImage(png(64, 48)), { type: 'image/png', width: 64, height: 48 });
  assert.deepEqual(sniffImage(jpegHead(1280, 800)), { type: 'image/jpeg', width: 1280, height: 800 });
  assert.equal(sniffImage(Buffer.from('<svg onload="alert(1)">')), null);
  assert.equal(sniffImage(Buffer.from('GIF89a....................')), null);
  assert.equal(sniffImage(Buffer.alloc(0)), null);
  // Cut off inside a segment: no size was ever stated, so it is not guessed.
  assert.equal(sniffImage(jpegHead(10, 10).subarray(0, 12)), null);
});

test('parseImages: the type, size and name are taken from checked values', () => {
  const [image] = parseImages([{ name: 'C:\\Users\\me\\shots\\a\u0007b.png', data: png(30, 20).toString('base64'), type: 'text/html' }]);
  assert.equal(image.type, 'image/png');
  assert.equal(image.name, 'ab.png');
  assert.deepEqual([image.width, image.height], [30, 20]);
  assert.deepEqual(parseImages(undefined), []);
});

test('parseImages: refuses what it should, naming the file', () => {
  const ok = { name: 'a.png', data: png(2, 2).toString('base64') };
  assert.throws(() => parseImages('a.png'), /must be a list/);
  assert.throws(() => parseImages([{ name: 'page.html', data: Buffer.from('<html>').toString('base64') }]), /page\.html is not a PNG or JPEG/);
  assert.throws(() => parseImages([{ name: 'x.png' }]), /x\.png arrived without its data/);
  assert.throws(() => parseImages(Array(MAX_IMAGES + 1).fill(ok)), /at most 8 images/);
  assert.throws(() => parseImages([{ name: 'wide.png', data: png(5000, 1).toString('base64') }]), /wide\.png is 5000 x 1/);
  const big = Buffer.concat([png(2, 2), Buffer.alloc(MAX_IMAGE_BYTES)]);
  assert.throws(() => parseImages([{ name: 'big.png', data: big.toString('base64') }]), (err: any) => {
    assert.equal(err.status, 413);
    return /big\.png is too large: the limit is 5 MB/.test(err.message);
  });
});

test('parseImages: a label is cleaned, and close-ups follow the image they are from', () => {
  const data = png(8, 8).toString('base64');
  const parts = IMAGE_PARTS.map((_, i) => png(4, 4 + i).toString('base64'));
  const images = parseImages([
    { name: 'a.png', data, label: '  Before\n"the" move  ', parts },
    { name: 'b.png', data, label: '   ' },
  ]);
  assert.deepEqual(images.map((i) => [i.name, i.label, i.part, i.height]), [
    ['a.png', "Before 'the' move", undefined, 8],
    ['a.png', undefined, 'top left', 4],
    ['a.png', undefined, 'top right', 5],
    ['a.png', undefined, 'bottom left', 6],
    ['a.png', undefined, 'bottom right', 7],
    ['b.png', undefined, undefined, 8],
  ]);
  assert.equal('label' in images[5], false, 'a blank label is no label');
  assert.equal(parseImages([{ name: 'a.png', data, label: 'x'.repeat(500) }])[0].label?.length, 60);
  // Close-ups do not use up the eight, and a partial set is refused.
  assert.equal(parseImages(Array(MAX_IMAGES).fill({ name: 'a.png', data, parts })).length, MAX_IMAGES * 5);
  assert.throws(() => parseImages([{ name: 'a.png', data, parts: parts.slice(1) }]), /close-ups of a\.png must be a list of 4/);
  assert.throws(() => parseImages([{ name: 'a.png', data, parts: [1, 2, 3, 4] }]), /a\.png arrived without its data/);
});

test('imageLegend: says which image is which, and nothing when there is nothing to say', () => {
  const parts = IMAGE_PARTS.map((part) => ref({ part }));
  assert.equal(imageLegend(undefined), '');
  assert.equal(imageLegend([ref(), ref()]), '');
  assert.equal(imageLegend([ref({ label: 'Before' }), ...parts, ref(), ref({ label: 'After' })]), [
    'Attached images, in order:',
    '- Image 1: "Before"',
    '- Images 2 to 5: enlarged, overlapping parts of image 1, for reading small text (top left, top right, bottom left, bottom right)',
    '- Image 6',
    '- Image 7: "After"',
  ].join('\n'));
});

test('a model that reads only the text is told the labels, and not of the close-ups', () => {
  const parts = IMAGE_PARTS.map((part) => ref({ part }));
  assert.equal(imageNote([ref({ label: 'Before' }), ...parts, ref({ label: 'After' })], ', not shown to you'),
    '(2 images were attached here ("Before", "After"), not shown to you)');
  assert.equal(imageNote([ref(), ...parts]), '(1 image was attached here)');
  assert.equal(imageNote([ref({ label: 'Before' }), ref()]), '(2 images were attached here ("Before", no label))');
});

test('canSee: a server that does not say is not a no', () => {
  assert.equal(canSee({ capabilities: ['completion', 'vision'] }), true);
  assert.equal(canSee({ capabilities: ['completion'] }), false);
  assert.equal(canSee({ capabilities: [] }), null);
  assert.equal(canSee(null), null);
});

test('the context meter counts images, up to what any model charges for one', () => {
  assert.equal(imageTokens(ref({ width: 1280, height: 800 })), 1000);
  assert.equal(imageTokens(ref({ width: 2048, height: 2048 })), 2100);
  const words = { role: 'user' as const, content: 'what is this?' };
  assert.equal(estimateMessages([{ ...words, images: [ref(), ref()] }]) - estimateMessages([words]), 2 * imageTokens(ref()));
  // The legend is text the model is sent, so it is counted like any other.
  const labeled = [ref({ label: 'Before' })];
  assert.equal(estimateMessages([{ ...words, images: labeled }]) - estimateMessages([words]),
    imageTokens(ref()) + Math.ceil((imageLegend(labeled).length + 2 + words.content.length) / 4) - Math.ceil(words.content.length / 4));
});

test('chat: images stay with the message they were attached to', () => {
  const picture = ref();
  const msgs = buildChatMessages({ endpointId: 'e', model: 'm' }, [
    entry({ kind: 'user', text: 'what is this?', images: [picture] }),
    entry({ text: 'a payslip' }),
    entry({ kind: 'user', text: 'and the total?' }),
  ], []);
  assert.deepEqual(msgs.map((m) => m.images), [[picture], undefined, undefined]);
});

test('chat: two user turns merged into one keep the images of both', () => {
  const one = ref({ id: 'one' });
  const two = ref({ id: 'two' });
  const first = entry({ kind: 'user', text: 'first', images: [one] });
  const msgs = buildChatMessages({ endpointId: 'e', model: 'm' }, [
    first,
    entry({ text: 'half an answ', error: 'cancelled' }), // not a turn, so its neighbors meet
    entry({ kind: 'user', text: 'second', images: [two] }),
  ], []);
  assert.equal(msgs.length, 1);
  assert.deepEqual(msgs[0].images, [one, two]);
  assert.deepEqual(first.images, [one], 'building a prompt must not write to the transcript');
});

test('council: every member is shown the image, and the consolidator is told there was one', () => {
  const entries = [
    entry({ kind: 'user', text: 'what is wrong here?', images: [ref()] }),
    entry({ memberIndex: 0, text: 'A' }),
    entry({ memberIndex: 1, text: 'B' }),
    entry({ kind: 'user', text: 'are you sure?' }),
  ];
  for (const member of [0, 1]) assert.deepEqual(buildMemberHistory(entries, member)[0].images, [ref()]);
  const prompt = joinedPrompts(entries);
  assert.match(prompt, /^what is wrong here\?\n\n\(1 image was attached here, which every member was shown and you are not\)\n\nFOLLOW-UP:\nare you sure\?$/);
});

test('council: an answer carried into a chat brings the image it was about', () => {
  const answer = entry({ memberIndex: 0, text: 'A' });
  const config = { prompt: 'q', members: [{ endpointId: 'e', model: 'm' }], consolidator: { endpointId: 'e', model: 'c', template: '' } } as CouncilConfig;
  const { entries } = memberChat(config, [entry({ kind: 'user', text: 'q', images: [ref()] }), answer], answer.id, () => 'n');
  assert.deepEqual(entries[0].images, [ref()]);
});

test('no model is ever sent the name of your file', () => {
  const asked = entry({ kind: 'user', speaker: 'You', text: 'what is this?', images: [ref({ data: 'QUJD' } as any)] });
  const messages = buildChatMessages({ endpointId: 'e', model: 'm' }, [asked], []);
  const sent = [
    JSON.stringify(toOllamaMessages(messages)),
    JSON.stringify(toOpenAiMessages(messages)),
    joinedPrompts([asked]),
    renderTranscriptText([asked]),
    renderSourceText([asked]),
  ];
  for (const text of sent) assert.doesNotMatch(text, /payslip/);
  assert.match(renderTranscriptText([asked]), /\(1 image was attached here\)/);
  assert.equal(imageNote([ref(), ref()]), '(2 images were attached here)');
});

test('each kind of server gets an image in the form it reads', () => {
  const messages = [
    { role: 'system' as const, content: 'be brief' },
    { role: 'user' as const, content: 'look', images: [{ ...ref({ type: 'image/jpeg' }), data: 'QUJD' }] },
  ];
  assert.deepEqual(toOllamaMessages(messages), [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'look', images: ['QUJD'] },
  ]);
  // Content stays a plain string where there is no image: some servers read
  // nothing else, and they worked before images existed.
  assert.deepEqual(toOpenAiMessages(messages), [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
    ] },
  ]);
});

function council(entries: TranscriptEntry[]): Session {
  return {
    id: 's1', mode: 'council', title: 'A council', createdAt: '', updatedAt: '', status: 'done', entries,
    config: { prompt: 'q', members: [{ endpointId: 'e', model: 'm' }], consolidator: { endpointId: 'e', model: 'c', template: '' } },
  } as Session;
}

test('export: one file says an image was there, the archive has it', () => {
  const session = council([
    entry({ kind: 'user', speaker: 'User', text: 'what is this?', images: [ref({ id: 'a', name: 'image.webp' }), ref({ id: 'gone' })] }),
    entry({ memberIndex: 0, model: 'm', text: 'a chart' }),
    entry({ kind: 'user', speaker: 'User', text: 'and this?', images: [ref({ id: 'b', name: 'image.webp', type: 'image/jpeg' })] }),
  ]);
  assert.match(sessionToMarkdown(session), /- Image attached: `image\.webp`, 640 x 400 \(not in this file\)/);

  const images = councilImages(session, (r) => (r.id === 'gone' ? undefined : Buffer.from(r.id)));
  assert.deepEqual([...images.values()].map((f) => f.name), ['images/01-image.png', 'images/02-image.jpg']);
  const [file] = councilToFiles(session, { images });
  assert.match(file.text, /\(images\/01-image\.png\)/);
  assert.match(file.text, /payslip march\.png`, 640 x 400 \(not in this archive\)/);
  assert.doesNotMatch(councilToFiles(session, { prompt: false })[0].text, /Image attached/);
});

test('export: a label is written down, and close-ups are in the archive but not listed as pictures', () => {
  const parts = IMAGE_PARTS.map((part, i) => ref({ id: `p${i}`, name: 'lan.pdf', part }));
  const session = council([
    entry({ kind: 'user', speaker: 'User', text: 'what moved?', images: [ref({ id: 'a', name: 'lan.pdf', label: 'Before' }), ...parts, ref({ id: 'b' })] }),
    entry({ memberIndex: 0, model: 'm', text: 'a switch' }),
  ]);
  assert.deepEqual(sessionToMarkdown(session).split('\n').filter((l) => l.startsWith('- Image')), [
    '- Image attached: "Before", `lan.pdf`, 640 x 400 (not in this file), sent with close-ups of its four corners',
    '- Image attached: `payslip march.png`, 640 x 400 (not in this file)',
  ]);
  assert.deepEqual([...councilImages(session, () => Buffer.from('x')).values()].slice(0, 3).map((f) => f.name),
    ['images/01-lan.png', 'images/02-lan-top-left.png', 'images/03-lan-top-right.png']);
});

test('images raise the size limit of a message, not of its text', async () => {
  const request = (body: unknown): IncomingMessage => {
    const req = new PassThrough() as unknown as IncomingMessage & PassThrough;
    (req as any).headers = {};
    queueMicrotask(() => req.end(JSON.stringify(body)));
    return req;
  };
  const picture = 'A'.repeat(4 * 1024 * 1024);
  const { body, images } = await readMessageBody(request({ text: 'look', images: [{ name: 'a', data: picture }] }));
  assert.deepEqual(body, { text: 'look' }, 'the images must not be left in what a caller might store');
  assert.equal((images as any)[0].data.length, picture.length);
  await assert.rejects(readMessageBody(request({ text: 'y'.repeat(1024 * 1024 + 10), images: [] })), /the limit is 1 MB per message/);
});

/* ---------- through the engine, against a stand-in for Ollama ---------- */

const received: any[] = [];
const ollama = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (req.url === '/api/show') {
    res.end(JSON.stringify({ model_info: {}, capabilities: body.model.startsWith('seeing') ? ['completion', 'vision'] : ['completion'] }));
    return;
  }
  received.push(body);
  res.end(JSON.stringify({ message: { content: 'ok' }, done: true, done_reason: 'stop', eval_count: 1 }) + '\n');
});
await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
store.save('config', { endpoints: [{ id: 'e', name: 'workshop-box', kind: 'ollama', baseUrl: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}` }] });
after(() => {
  ollama.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const idle = async (user: string): Promise<void> => {
  for (let i = 0; i < 200 && engine.getState(user).phase === 'generating'; i++) await new Promise((r) => setTimeout(r, 10));
};
const imageFiles = (user: string, id: string): string[] => {
  try { return fs.readdirSync(path.join(dataDir, 'users', user, 'images', id)); } catch { return []; }
};
const picture = () => parseImages([{ name: 'shot.png', data: png(8, 8).toString('base64') }]);

test('a chat sends the image, keeps it out of the transcript, and deletes it with the session', async () => {
  const id = engine.startChat('ann', { endpointId: 'e', model: 'seeing' });
  engine.chatSend('ann', 'what is this?', picture());
  await idle('ann');
  engine.chatSend('ann', 'and now?');
  await idle('ann');

  const data = png(8, 8).toString('base64');
  assert.deepEqual(received.at(-1).messages, [
    { role: 'user', content: 'what is this?', images: [data] },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'and now?' },
  ], 'a later turn still shows the model the earlier image');
  const stored = store.loadSession<Session>('ann', id)!;
  assert.ok(!JSON.stringify(stored).includes(data), 'no image data in the session file');
  assert.equal(imageFiles('ann', id).length, 1);

  // A fork owns its copies: the original can go and the fork still has them.
  const fork = engine.forkSession('ann', id, stored.entries[1].id);
  assert.ok(engine.releaseForDelete('ann', id));
  store.deleteSession('ann', id);
  assert.deepEqual(imageFiles('ann', id), []);
  assert.equal(imageFiles('ann', fork.id).length, 1);
  engine.chatSend('ann', 'still there?');
  await idle('ann');
  assert.deepEqual(received.at(-1).messages[0].images, [data]);

  // A file lost from under the session costs the picture, not the conversation.
  fs.rmSync(path.join(dataDir, 'users', 'ann', 'images', fork.id), { recursive: true });
  engine.chatSend('ann', 'and after that?');
  await idle('ann');
  assert.equal(received.at(-1).messages[0].images, undefined);
  assert.match(received.at(-1).messages[0].content, /An image attached here can no longer be shown/);
});

test('labels and close-ups reach the model numbered as it receives them, on every turn and in a fork', async () => {
  const data = (n: number) => png(8, n).toString('base64');
  const diagrams = (first: number) => parseImages([
    { name: 'secret site.pdf', data: data(first), label: 'Before', parts: IMAGE_PARTS.map((_, i) => data(first + 1 + i)) },
    { name: 'secret site.pdf', data: data(first + 5), label: 'After' },
  ]);
  const id = engine.startChat('fay', { endpointId: 'e', model: 'seeing' });
  engine.chatSend('fay', 'what moved?', diagrams(10));
  await idle('fay');

  const sent = received.at(-1).messages[0];
  assert.deepEqual(sent.images, [10, 11, 12, 13, 14, 15].map(data));
  assert.equal(sent.content, [
    'Attached images, in order:',
    '- Image 1: "Before"',
    '- Images 2 to 5: enlarged, overlapping parts of image 1, for reading small text (top left, top right, bottom left, bottom right)',
    '- Image 6: "After"',
    '',
    'what moved?',
  ].join('\n'));
  assert.doesNotMatch(JSON.stringify(sent), /secret/);
  const stored = store.loadSession<Session>('fay', id)!;
  assert.equal(stored.entries[0].text, 'what moved?', 'the transcript keeps what you wrote');

  const fork = engine.forkSession('fay', id, stored.entries[1].id);
  engine.chatSend('fay', 'and now?');
  await idle('fay');
  assert.deepEqual(received.at(-1).messages[0], sent, 'a fork sends what the original did');

  // Losing a picture loses its close-ups with it, rather than leave them to be
  // read as parts of another one, and what is left is numbered afresh.
  const dir = path.join(dataDir, 'users', 'fay', 'images', fork.id);
  fs.rmSync(path.join(dir, `${stored.entries[0].images![0].id}.png`));
  engine.chatSend('fay', 'and after that?');
  await idle('fay');
  const after = received.at(-1).messages[0];
  assert.deepEqual(after.images, [data(15)]);
  assert.match(after.content, /^Attached images, in order:\n- Image 1: "After"\n\nwhat moved\?\n\n\(An image attached here/);
});

test('one account cannot reach another account\'s image', async () => {
  const id = engine.startChat('bea', { endpointId: 'e', model: 'seeing' });
  engine.chatSend('bea', 'mine', picture());
  await idle('bea');
  const image = store.loadSession<Session>('bea', id)!.entries[0].images![0];
  assert.ok(store.loadImage('bea', id, image.id));
  assert.equal(store.loadImage('cal', id, image.id), null);
  assert.equal(store.loadImage('bea', id, '../../sessions/x'), null);
  assert.throws(() => store.loadImage('bea', '..', image.id), /bad session id/);
});

test('a seat that cannot see is refused by name, before anything is stored', async () => {
  const members = [{ endpointId: 'e', model: 'seeing' }, { endpointId: 'e', model: 'reader-a' }, { endpointId: 'e', model: 'reader-b' }, { endpointId: 'e', model: 'reader-a' }];
  await assert.rejects(engine.requireCouncilSight(members), /reader-a, reader-b cannot see images\. Remove the image, or uncheck those members\./);
  await engine.requireCouncilSight(members.slice(0, 1));
});

test('a conversation that already has an image fails plainly on a model that cannot see', async () => {
  const id = engine.startChat('dot', { endpointId: 'e', model: 'reader' });
  const before = received.length;
  engine.chatSend('dot', 'what is this?', picture()); // past the route's check, as an imported session is
  await idle('dot');
  const reply = store.loadSession<Session>('dot', id)!.entries.at(-1)!;
  assert.match(reply.error ?? '', /reader cannot see images, and this conversation has one/);
  assert.equal(received.length, before, 'the server is not asked to do what it would refuse');
});

test('a council shows every member the image and the consolidator none', async () => {
  const before = received.length;
  const id = engine.startCouncil('eve', {
    prompt: 'what is wrong here?',
    members: [{ endpointId: 'e', model: 'seeing-a' }, { endpointId: 'e', model: 'seeing-b' }],
    consolidator: { endpointId: 'e', model: 'seeing-c', template: '{{PROMPT}} {{RESPONSES}}' },
  }, picture());
  await idle('eve');
  const sent = received.slice(before);
  assert.deepEqual(sent.map((b) => [b.model, b.messages[0].images?.length ?? 0]), [['seeing-a', 1], ['seeing-b', 1], ['seeing-c', 0]]);
  assert.match(sent[2].messages[0].content, /1 image was attached here/);
  assert.equal((store.loadSession<Session>('eve', id)!.config as any).images, undefined);
});
