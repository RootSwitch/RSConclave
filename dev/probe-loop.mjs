// The loop stop, end to end: a council with a member whose reasoning loops,
// and a chat with the same model. The unit tests pin the measure
// (server/test/loopwatch.test.ts); this pins what a stopped turn does to a run
// - the council has to move past it like a skip, not stop like a cancel.
//
//   npm run mock                                                # terminal 1
//   PORT=7811 RSCONCLAVE_DATA=$(mktemp -d) node server/main.ts  # terminal 2
//   BASE=http://127.0.0.1:7811 node dev/probe-loop.mjs          # terminal 3
//
// mock-looper streams ordinary reasoning, then one sentence with a different
// word each line, which is the hard case: it compresses to about 11%, under the
// 15% line but over the 6% one, so only the held stop catches it.
const B = process.env.BASE ?? 'http://127.0.0.1:7811';
const EP = process.env.MOCK ?? 'http://127.0.0.1:11435';
const JAR = [];
const api = async (m, p, b) => {
  const r = await fetch(B + p, {
    method: m,
    headers: { 'content-type': 'application/json', ...(JAR.length ? { cookie: JAR[0] } : {}) },
    body: b === undefined ? undefined : JSON.stringify(b),
  });
  const sc = r.headers.get('set-cookie');
  if (sc) JAR[0] = sc.split(';')[0];
  const t = await r.text();
  if (!r.ok) throw new Error(`${m} ${p} -> ${r.status} ${t.slice(0, 140)}`);
  return t && r.headers.get('content-type')?.includes('json') ? JSON.parse(t) : t;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (l, ok, x) => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${l}`); if (!ok) { fails++; if (x) console.log('        ' + String(x).slice(0, 200)); } };

async function settle(sessionId) {
  for (let i = 0; i < 600; i++) {
    await sleep(300);
    const st = await api('GET', '/api/state');
    if (st.phase !== 'generating' && st.phase !== 'auto_stepping') break;
  }
  await sleep(500);
  return api('GET', `/api/sessions/${sessionId}`);
}

/*
 * Sign in the way this server wants. A fresh instance is claimed and a used one
 * is logged in to. RSOperator's single-user mode signs a loopback caller in by
 * itself and refuses both setup and login - it once failed every probe at this
 * line - so there the probe carries on as whoever /api/session says it is.
 */
const who = await api('GET', '/api/session');
if (!who.authenticated) {
  await api('POST', who.needsSetup ? '/api/setup' : '/api/login', { username: 'prober', password: 'password-1' });
}
await api('PUT', '/api/config', { endpoints: [{ id: 'e1', name: 'Box', baseUrl: EP, kind: 'ollama' }] });

console.log('\n=== a council member that loops is stopped, and the council carries on ===');
{
  const members = ['mock-jester:7b', 'mock-looper:7b', 'mock-jester:7b'].map((model) => ({ endpointId: 'e1', model }));
  const consolidator = { ...members[0], template: '{{RESPONSES}}' };
  const t0 = Date.now();
  const { sessionId } = await api('POST', '/api/council/start', { prompt: 'loop test', members, consolidator });
  const s = await settle(sessionId);
  const m1 = s.entries.filter((e) => e.memberIndex === 1).at(-1);
  const m2 = s.entries.filter((e) => e.memberIndex === 2).at(-1);
  console.log(`  entries: ${s.entries.map((e) => `${e.kind}${e.memberIndex ?? ''}${e.error ? '/' + e.error : ''}`).join(', ')} | status ${s.status} | ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log(`  looping member stopped after ${m1?.text?.length?.toLocaleString()} characters`);
  check("the looping member reads 'looping'", m1?.error === 'looping', JSON.stringify({ error: m1?.error }));
  // mock-looper would write ~4,000 lines (~280,000 characters) and then answer
  // if nothing stopped it; the held stop lands just past 52,000.
  check('it was stopped near the hold, not at the end', m1 && m1.text.length > 50_000 && m1.text.length < 70_000, m1?.text?.length);
  check('its reasoning text is kept', m1?.text?.includes('ask for'));
  check('the council carried on to member 3', !!m2 && !m2.error && m2.text.length > 0, JSON.stringify({ error: m2?.error }));
  check('consolidation still happened', s.entries.some((e) => e.kind === 'consolidation'));
  check("the session ended 'done', not 'stopped'", s.status === 'done', s.status);
  const md = await api('GET', `/api/sessions/${sessionId}/export.md?reasoning=0`);
  check('the markdown export marks it', /stopped because it had started repeating itself/.test(md));
  check('and leaves its reasoning out when asked', !/ask for/.test(md));
}

console.log('\n=== a chat reply that loops is stopped, and the chat stays usable ===');
{
  const { sessionId } = await api('POST', '/api/chat/start', { endpointId: 'e1', model: 'mock-looper:7b' });
  await api('POST', '/api/chat/send', { text: 'loop test' });
  let s = await settle(sessionId);
  const reply = s.entries.at(-1);
  check("the reply reads 'looping'", reply?.error === 'looping', JSON.stringify({ kind: reply?.kind, error: reply?.error }));
  const st = await api('GET', '/api/state');
  check('the chat is waiting for the next message', st.phase === 'awaiting_gate', st.phase);
  // Continue is for a reply that was cut off; carrying on a loop is not.
  let refused = false;
  try { await api('POST', '/api/chat/continue', {}); } catch { refused = true; }
  check('Continue is refused for it', refused);
  await api('POST', '/api/chat/send', { text: 'try again' });
  s = await settle(sessionId);
  check('a second message still gets a turn', s.entries.filter((e) => e.kind === 'participant').length === 2);
}

console.log(fails ? `\n${fails} FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
