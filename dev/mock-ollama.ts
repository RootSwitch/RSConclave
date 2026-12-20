// Fake Ollama server for testing without the GPU box.
// Run: node dev/mock-ollama.ts   (listens on 127.0.0.1:11435)
// A second box for parallel councils: the same with MOCK_HOST=127.0.0.2, which
// the app counts as another machine.
// Streams canned tokens at ~30 tok/s, honors client abort, simulates model-load delay.
import http from 'node:http';
import { readFileSync } from 'node:fs';

const PORT = Number(process.env.MOCK_PORT ?? 11435);
const HOST = process.env.MOCK_HOST ?? '127.0.0.1';
const MODELS = ['mock-sage:30b', 'mock-scribe:13b', 'mock-jester:7b', 'mock-cutoff:7b', 'mock-looper:7b', 'mock-oracle:12b'];
// The two that report the vision capability. The others refuse an image the
// way Ollama does, so a seat that cannot see can be tried here too.
const SEEING = ['mock-sage:30b', 'mock-oracle:12b'];

/*
 * mock-looper's material: the README's own vocabulary, so the loop it writes
 * swaps in a real word per line the way the loop that prompted the stop did
 * ("If they say it's due to joy, ask for joy."). Real words matter - a loop
 * built from random letters compresses worse than one built from English, and
 * would test a different number than the one seen in the wild.
 */
const LOOP_WORDS = [...new Set(
  readFileSync(new URL('../README.md', import.meta.url), 'utf8').toLowerCase().match(/[a-z]{4,}/g) ?? [],
)];

const LOREM =
  `As {model}, I have considered the question carefully. The core issue splits into three parts. ` +
  `First, the framing itself deserves scrutiny - assumptions hide there. Second, the practical ` +
  `constraints matter more than elegance. Third, any answer must survive contact with reality. ` +
  `On balance I lean toward a measured approach, noting that {model} tends to weigh caution heavily. ` +
  `In conclusion: proceed, but instrument everything and revisit after the first failure.`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/api/tags') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: MODELS.map((name) => ({ name, size: 1 })) }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/show') {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const model: string = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').model ?? '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      // mock-sage has a tiny Modelfile num_ctx to exercise the truncation warning
      parameters: model.startsWith('mock-sage') ? 'num_ctx 2048\nstop "<|end|>"' : 'stop "<|end|>"',
      model_info: { 'general.architecture': 'mock', 'mock.context_length': 8192 },
      capabilities: SEEING.includes(model) ? ['completion', 'vision'] : ['completion'],
    }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/ps') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: MODELS[0], size_vram: 1.5e9 }] }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const model: string = body.model ?? 'unknown';
    const numPredict: number = Number(body.options?.num_predict ?? 0) || 0;
    const images: string[] = (body.messages ?? []).flatMap((m: any) => m.images ?? []);
    if (images.length && !SEEING.includes(model)) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'image input is not supported - hint: if this is unexpected, you may need to provide the mmproj' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });

    let aborted = false;
    req.on('close', () => (aborted = true));

    // simulate model load time on first token
    await sleep(1200);

    /*
     * A reasoning loop: a paragraph of ordinary reasoning, then one sentence
     * with a different word each line, fast, in the separate thinking field.
     * The client is expected to stop it (server/loopwatch.ts) somewhere past
     * 50,000 characters. If nothing does, it gives up after 4,000 lines and
     * answers, so a broken stop shows up as a finished turn, not a hang.
     */
    if (model.startsWith('mock-looper')) {
      const think = (t: string) => res.write(JSON.stringify({ model, message: { role: 'assistant', content: '', thinking: t }, done: false }) + '\n');
      think('The user wants ideas for what else could cause a per-flow cap and how to frame it for the ISP. '
        + 'Start with what the tests rule out, then list what to check, then draft the message. ');
      let count = 0;
      for (let i = 0; i < 4000; i++) {
        if (aborted) return;
        const w = LOOP_WORDS[i % LOOP_WORDS.length];
        think(`\n\nNeed maybe include "If they say it's due to ${w}, ask for ${w}." Good.`);
        count++;
        if (i % 25 === 0) await sleep(2);
      }
      res.write(JSON.stringify({ model, message: { role: 'assistant', content: 'Here is the answer.' }, done: false }) + '\n');
      res.write(JSON.stringify({ model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: count, total_duration: count * 33e6 }) + '\n');
      return res.end();
    }

    // Two reasoning shapes on purpose: mock-sage puts <think> INLINE in
    // content (older templates); mock-scribe streams a SEPARATE thinking
    // field first (modern Ollama). Both must land in the same place.
    // It cannot see, but it can say what reached it, which is what a check of
    // the attachment path needs: how many, what they really are, and how big.
    const seen = images.map((data) => {
      const b = Buffer.from(data, 'base64');
      const kind = b.toString('latin1', 1, 4) === 'PNG' ? 'PNG' : b[0] === 0xff && b[1] === 0xd8 ? 'JPEG' : 'something that is not an image';
      return `a ${kind} of ${b.length} bytes`;
    });
    const text = (model.startsWith('mock-sage') ? '<think> pondering the imponderable… </think> ' : '') +
      (seen.length ? `I was shown ${seen.length} (${seen.join(', ')}). ` : '') +
      LOREM.replaceAll('{model}', model);
    const words = text.split(' ');
    let count = 0;
    if (model.startsWith('mock-scribe')) {
      // slower cadence on purpose: a multi-second reasoning window is what
      // real reasoning models produce, and what UI checks need to catch
      for (const w of 'weighing every angle of this question with great care before committing to anything'.split(' ')) {
        if (aborted) return;
        res.write(JSON.stringify({ model, message: { role: 'assistant', content: '', thinking: w + ' ' }, done: false }) + '\n');
        count++;
        await sleep(150);
      }
    }
    for (const w of words) {
      if (aborted) return;
      res.write(JSON.stringify({ model, message: { role: 'assistant', content: w + ' ' }, done: false }) + '\n');
      count++;
      /*
       * The runner dying mid-generation: real tokens, then the connection
       * closes with NO done frame. Observed in the wild as "the model just
       * stopped mid-sentence" - an OOM-killed runner on a card that could
       * not hold the model at that context. The client must not read this
       * as a finished answer.
       */
      // res.end(), not destroy(): a CLEAN close with no done frame, which is
      // what the client cannot tell from a finished answer. A destroyed socket
      // makes fetch throw and already surfaces as an error.
      if (model.startsWith('mock-cutoff') && count > 6) return res.end();
      /*
       * The output cap. Real Ollama stops at num_predict and says
       * done_reason "length"; the mock ignored it and always finished
       * cleanly, so the commonest way a turn ends unfinished had no way to
       * be reproduced here at all.
       */
      if (numPredict > 0 && count >= numPredict) {
        res.write(JSON.stringify({ model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'length', eval_count: count, total_duration: count * 33e6 }) + '\n');
        return res.end();
      }
      await sleep(33);
    }
    res.write(JSON.stringify({ model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: count, total_duration: count * 33e6 }) + '\n');
    res.end();
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

server.listen(PORT, HOST, () => {
  console.log(`mock-ollama listening on http://${HOST}:${PORT} with models: ${MODELS.join(', ')}`);
});
