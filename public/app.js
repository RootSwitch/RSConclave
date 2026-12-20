// App shell: global state, SSE client with reconnect, view switching, session list.
'use strict';

/* ---------- tiny DOM helpers (used by all views) ---------- */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

/**
 * Render entry text with <think> blocks collapsed. Only used for COMPLETED
 * entries - streaming entries stay plain text so token appends keep working.
 */
function renderEntryText(container, text, entryKind) {
  container.replaceChildren();
  container.classList.remove('md');
  /*
   * A person's own words are never reasoning output, and searching them for
   * "<think>" anywhere would fold away part of a message that merely mentions
   * the tag - which people using this app have every reason to do.
   */
  if (entryKind === 'user') {
    mdRender(container, text);
    return;
  }
  /*
   * EVERY think block, in place.
   *
   * The old pattern was anchored at the start and matched once, so a model that
   * interleaves reasoning with content - which the provider normaliser
   * legitimately produces - had its second block rendered as literal "<think>"
   * text in the transcript. Safe (it is a text node) but it dumps reasoning into
   * the middle of the answer with no delimiter.
   *
   * Walking the string keeps document order, so a fold sits where its thinking
   * actually happened rather than being hoisted to the top.
   */
  const re = /<think>([\s\S]*?)(?:<\/think>|$)/g;
  const parts = [];
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(last, m.index);
    if (before.trim()) parts.push({ prose: before });
    if (m[1].trim()) parts.push({ think: m[1] });
    last = m.index + m[0].length;
    if (m[0].length === 0) break; // defensive: never spin on a zero-width match
  }
  if (!parts.length && last === 0) {
    // No thinking at all, which is the common case - render the whole thing.
    mdRender(container, text);
    return;
  }
  const tail = text.slice(last);
  if (tail.trim()) parts.push({ prose: tail });
  for (const p of parts) {
    if (p.think !== undefined) {
      container.append(
        el('details', { class: 'think' },
          el('summary', {}, 'thinking…'),
          el('div', { class: 'think-body' }, p.think.trim())),
      );
    } else {
      // Thinking stays plain inside its fold - it is scratch work, not a
      // document - so only prose goes through the markdown renderer.
      const block = el('div', {});
      mdRender(block, p.prose.trim());
      container.append(block);
    }
  }
}

/*
 * What a streaming entry shows while "hide reasoning" is on: the prose, with
 * every <think> block - closed or still open - removed.
 *
 * Live reasoning is scratch work, and some models are neurotic out loud:
 * debating tone, reminding themselves what they are, second-guessing a
 * finished answer. Watching that in real time is distracting at best. This is
 * DISPLAY-ONLY - every token still lands in the entry, and the completed card
 * still carries the full fold - so hiding costs nothing but the spectacle.
 *
 * The trailing-fragment trim stops a half-arrived "<thi" from flashing as
 * literal text for one token before the rest of the tag lands.
 */
function visibleDuringStream(text) {
  const closed = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  const open = closed.indexOf('<think>');
  let visible = open === -1 ? closed : closed.slice(0, open);
  const lt = visible.lastIndexOf('<');
  if (lt !== -1 && lt >= visible.length - 7 && '<think>'.startsWith(visible.slice(lt))) {
    visible = visible.slice(0, lt);
  }
  return visible.replace(/^\s+/, '');
}

/** What an answer still being written shows of its text so far. */
const liveText = (text) => (App.hideThinking ? visibleDuringStream(text) : text);

/**
 * Is this entry finished?
 *
 * NOT "does it have stats": only a model turn ever gets stats, so human turns,
 * narrator injections and every entry of an imported session (import strips
 * stats) looked like they were still streaming - forever. That cost them their
 * copy and fork buttons, left a live "streaming" pill on a paused session, and
 * kept their text rendering as plain text instead of markdown.
 *
 * An entry is in flight only while it is the one the engine is currently
 * writing, so anything that is not the live speaker is done by definition.
 */
function entryComplete(entry, isStreamingNow = false) {
  if (entry.kind === 'error' || entry.error) return true;
  if (entry.stats?.durationMs !== undefined) return true;
  return !isStreamingNow;
}

/*
 * Elapsed time is wall clock, because "how long did I wait" is the honest
 * answer to that. The RATE is computed from the provider's own generation
 * time where it gave one: a cold model charges its load against the first
 * turn, so 80 tokens after a 6-second load reported 12 tok/s for a model
 * generating at 79 - and every conversation then looked like it sped up.
 */
function statsLine(stats, text) {
  if (!stats || stats.durationMs === undefined) return '';
  const secs = stats.durationMs / 1000;
  const est = stats.evalCount === undefined ? estimatedOutput(text) : null;
  let s = `${stats.evalCount ?? (est ? `~${est}` : '?')} tok · ${secs.toFixed(1)}s`;
  const rate = rateOf(stats);
  if (rate) s += ` · ${rate.toFixed(1)} tok/s`;
  return s;
}

/*
 * Tokens a turn produced, estimated from its text, for the turns the server
 * never counted. Ollama reports eval_count only in its final frame, which a
 * skipped or cancelled turn never receives, and an OpenAI-compatible server
 * reports none at all. Reasoning is included: it was generated, and it filled
 * the window. Four characters per token, so a floor on code and markdown - the
 * line marks it "~" and carries no rate.
 */
function estimatedOutput(text) {
  const n = estimateTokens((text ?? '').replace(/<\/?think>/g, ''));
  return n > 0 ? n : null;
}

/** Tooltip for a stats line whose count is an estimate; undefined when exact. */
function statsTitle(stats) {
  return stats && stats.evalCount === undefined
    ? 'Estimated from the text, at about 4 characters per token - the server reported no count for this turn.'
    : undefined;
}

/*
 * Tokens in an answer being written, before anyone has counted them.
 *
 * Ollama streams close to one token per frame, so the frames are the better
 * count. Against its own final eval_count, over three models writing prose and
 * code, frames came out 3 to 14% low, where four characters per token ran
 * from 31% low on code to 18% high on prose. A server that packs several
 * tokens into a frame gives itself away by the size of them, and gets the
 * character estimate instead.
 */
const TOKEN_SIZED_FRAME = 8; // characters; English averages 4 to 5 a token
function liveTokens(entryId) {
  const { chars, deltas } = App.live.get(entryId) ?? {};
  if (!chars) return 0;
  return deltas && chars / deltas <= TOKEN_SIZED_FRAME ? deltas : Math.ceil(chars / 4);
}

/*
 * "~42 tok/s" for an answer being written: its average since the first token,
 * the same thing the finished line reports, so the two agree to within the
 * estimate. Nothing for the first second, when one burst reads as hundreds.
 */
function liveRate(entryId) {
  const tokens = liveTokens(entryId);
  const start = App.live.get(entryId)?.start ?? null;
  const ms = start === null ? 0 : performance.now() - start;
  if (!tokens || ms < 1000) return '';
  const rate = tokens / (ms / 1000);
  return `~${rate.toFixed(rate < 10 ? 1 : 0)} tok/s`;
}

/** "~3.4k tok · ~42 tok/s", or as much of it as is known yet. */
function liveLine(entryId) {
  const tokens = liveTokens(entryId);
  return tokens ? [`~${fmtK(tokens)} tok`, liveRate(entryId)].filter(Boolean).join(' · ') : '';
}

/** What the pill on an unfinished entry says, from the full text so far. */
function livePillText(entryId, text) {
  const line = liveLine(entryId);
  /*
   * Nothing has arrived: the model is still loading or reading the prompt,
   * which on a large one is minutes. "streaming" there contradicted the
   * status line saying it was loading. No text but a live count is a page
   * that has just reconnected, not a model that has not started.
   */
  if (!text && !line) return 'waiting';
  // An open <think> with no close yet means the model is still reasoning -
  // say so instead of the generic "streaming", which reads as the answer.
  const state = text.includes('<think>') && !text.includes('</think>') ? 'reasoning' : 'streaming';
  return line ? `${state} · ${line}` : state;
}

/** That pill. App.appendToken keeps it current between renders. */
function livePill(entry) {
  return el('span', { class: 'badge busy' }, livePillText(entry.id, entry.text));
}

/** Tokens per second for one turn, load time excluded where the provider says. */
function rateOf(stats) {
  const n = stats?.evalCount;
  if (!n) return null;
  const ms = stats.evalDurationMs ?? stats.durationMs;
  return ms > 0 ? n / (ms / 1000) : null;
}

/**
 * Generation rate per model turn, oldest first. Only turns that actually
 * generated: a skipped, cancelled or errored entry has no rate, and carrying a
 * zero for it would draw a cliff that never happened.
 */
function turnRates(session) {
  const out = [];
  for (const e of session?.entries ?? []) {
    if (e.kind !== 'participant' && e.kind !== 'consolidation') continue;
    const rate = rateOf(e.stats);
    if (!rate) continue;
    out.push({ rate, speaker: e.speaker, tokens: e.stats.evalCount });
  }
  return out;
}

/*
 * A sparkline of tokens/sec across a conversation's turns.
 *
 * This is not decoration. A rate that halves partway through a conversation is
 * the visible symptom of a context window the card cannot actually hold: as
 * the transcript grows, Ollama spills layers to system RAM and throughput
 * collapses. On a 24 GB card that showed up as 60 t/s falling to 15 - a change
 * you feel long before you would think to go looking for it, and one that no
 * single turn's number makes obvious.
 *
 * Inline SVG rather than a canvas or a library: it scales with the theme's
 * font colour, costs no dependency, and the whole drawing is a dozen numbers.
 */
function rateSparkline(session) {
  const rates = turnRates(session);
  // Two points is a line segment - it has a slope but no shape, and reading a
  // trend from it would be inviting a conclusion the data cannot support.
  if (rates.length < 3) return null;

  const vals = rates.map((r) => r.rate);
  const max = Math.max(...vals);
  const min = Math.min(...vals);
  const W = 96, H = 18, PAD = 2;
  /*
   * Baselined at zero, not at the minimum.
   *
   * Scaling to min-max makes every sparkline fill the box, so a conversation
   * holding 88.2 to 89.2 tok/s drew a violent zigzag while the tooltip beside
   * it said "Steady". For a RATE, zero is a real quantity and proportion is the
   * thing being read: flat should look flat, and the 60-to-15 collapse this
   * exists to reveal still falls three quarters of the way down the box.
   */
  const top = max * 1.1 || 1;
  const x = (i) => PAD + (i * (W - 2 * PAD)) / (vals.length - 1);
  const y = (v) => H - PAD - (v / top) * (H - 2 * PAD);
  const points = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

  /*
   * "Slower" compares the last few turns with the first few rather than last
   * against first: a single unlucky turn should not label a conversation as
   * degrading, and a single fast one should not hide that it is.
   */
  const head = vals.slice(0, Math.min(3, vals.length));
  const tail = vals.slice(-Math.min(3, vals.length));
  const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const drop = 1 - avg(tail) / avg(head);
  const degraded = drop >= 0.35;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', String(W));
  svg.setAttribute('height', String(H));
  svg.setAttribute('class', 'rate-spark' + (degraded ? ' degraded' : ''));
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  line.setAttribute('points', points);
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', 'currentColor');
  line.setAttribute('stroke-width', '1.5');
  line.setAttribute('stroke-linejoin', 'round');
  line.setAttribute('stroke-linecap', 'round');
  svg.append(line);
  // The last turn marked, because "where is it now" is the question being asked.
  const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  dot.setAttribute('cx', x(vals.length - 1).toFixed(1));
  dot.setAttribute('cy', y(vals[vals.length - 1]).toFixed(1));
  dot.setAttribute('r', '2');
  dot.setAttribute('fill', 'currentColor');
  svg.append(dot);

  const label = el('span', { class: 'muted' },
    `${vals[vals.length - 1].toFixed(0)} tok/s`);
  const wrap = el('span', {
    class: 'row rate-spark-wrap',
    style: 'gap: 5px',
    title: `Generation rate over ${vals.length} turns, oldest first.\n`
      + `high ${max.toFixed(1)}, low ${min.toFixed(1)} tok/s\n`
      + (degraded
        ? `Down ${Math.round(drop * 100)}% from the opening turns. On a local model that usually means `
          + `the context has grown past what the card holds, and layers are spilling to system RAM.`
        : 'Steady.'),
  }, svg, label);
  return wrap;
}

/** 4096 → "4k", 262144 → "256k", 1200 → "1.2k" */
/*
 * Client-side twin of estimate() in server/tokens.ts, same four-chars-per-token
 * rule. Duplicated rather than fetched: this runs on every keystroke of a
 * prompt that may be tens of thousands of characters, and a round trip per
 * character to agree with the server would cost more than the two drifting.
 * If one changes, change both.
 *
 * It is a rough count and it runs LOW on the text most worth checking:
 * markdown with code blocks, paths and JSON packs more tokens per character
 * than prose. Everything built on it is therefore phrased as "about".
 */
function estimateTokens(text) {
  return Math.ceil((text ?? '').length / 4);
}

/*
 * Room left for the answer. num_ctx covers input AND output, so a prompt that
 * exactly fills the window leaves the model nowhere to reply from. A reasoning
 * model that spends its budget inside <think> wants considerably more than
 * this; the figure is a floor, not a recommendation.
 */
const REPLY_HEADROOM_TOKENS = 1024;

/*
 * What one member's answer costs the consolidator, for projecting a run that
 * has not happened yet. There is no honest way to know this in advance - the
 * responses do not exist - so the assumption is stated wherever the number
 * derived from it is shown.
 */
const ASSUMED_REPLY_TOKENS = 1024;

/*
 * The roundtable's framing preamble - who you are, who else is here, how
 * other turns are labelled, do not speak for anyone else. Built server-side
 * in roundtable.ts buildSystemPrompt and roughly fixed in length, so a
 * constant is closer to the truth than leaving it out of a seat's standing
 * cost entirely. Generous on purpose: under-reporting overhead is the failure
 * that matters.
 */
const ROUNDTABLE_FRAMING_TOKENS = 90;

/**
 * What a persona costs a seat wearing it: its prompt plus everything it
 * remembers, both sent on every turn. Zero for no persona, which is why a
 * seat without one is measured on the prompt alone.
 */
function personaTokens(personaId) {
  const p = App.personas.find((x) => x.id === personaId);
  if (!p) return 0;
  // Per entry: the text, plus the date line and the blank line between them.
  const memory = (p.memories ?? []).reduce((n, m) => n + estimateTokens(m.text) + 14, 0);
  return estimateTokens(p.systemPrompt ?? '') + memory;
}

/** Rough token cost of a set of attached documents, framing included. */
function documentTokens(ids) {
  if (!ids?.length) return 0;
  let total = 30; // the framing line
  for (const id of ids) {
    const d = App.documents.find((x) => x.id === id);
    if (d?.text?.trim()) total += estimateTokens(d.text) + estimateTokens(d.name) * 2 + 16;
  }
  return total;
}

/**
 * A fold of checkboxes for attaching reference material to a conversation.
 * One builder for chat and council, so the two cannot drift - and a fold
 * rather than a multi-select because a document's size belongs next to its
 * name at the moment of attaching: the DIGEST is ~21k tokens, and choosing it
 * should feel like choosing 21k tokens.
 *
 * getSelected/setSelected keep the state with the caller; onChange fires so
 * the fit checks can recount.
 */
function documentsFold(state, onChange) {
  /*
   * An empty library used to render nothing at all, on the reasoning that the
   * fold would only say "go to Settings". That reasoning was wrong in the one
   * case it mattered: someone who knows the feature exists and cannot find the
   * control has no way to tell "you have no documents" from "you are running
   * an old build". So the empty state says which, and offers the way out.
   * Personas already work this way (the picker renders empty, and saving a
   * memory says "add one in Settings first"), so this is also the two halves
   * of the app agreeing. It disappears for good after the first document.
   */
  if (!App.documents.length) {
    return el('div', { class: 'row' },
      el('span', { class: 'muted' }, 'No reference material in the library yet.'),
      el('button', { class: 'mini', onclick: () => { Settings.mount(); showView('settings'); } }, 'Add one in Settings'),
    );
  }
  const boxes = App.documents.map((d) => {
    const cb = el('input', { type: 'checkbox' });
    cb.checked = state.ids.includes(d.id);
    cb.onchange = () => {
      state.ids = App.documents.filter((x) => (x.id === d.id ? cb.checked : state.ids.includes(x.id))).map((x) => x.id);
      sync();
      onChange?.();
    };
    return { d, cb };
  });
  const summary = el('summary', {}, 'Reference material');
  const sync = () => {
    const n = state.ids.length;
    const tok = documentTokens(state.ids);
    summary.textContent = n
      ? `Reference material - ${n} attached, about ${fmtK(tok)} tokens on every turn`
      : 'Reference material (optional)';
  };
  sync();
  // A preset or clone rewrites state.ids from outside after the boxes were
  // built; this puts the checkboxes back in agreement with it.
  state.sync = () => {
    for (const { d, cb } of boxes) cb.checked = state.ids.includes(d.id);
    sync();
  };
  return el('details', {},
    summary,
    el('div', { class: 'col' },
      el('span', { class: 'muted' },
        'Attached documents ride with every turn of this conversation, verbatim. Manage the library in Settings.'),
      ...boxes.map(({ d, cb }) => el('label', { class: 'row', style: 'gap: 6px' },
        cb,
        el('span', {}, d.name),
        el('span', { class: 'prompt-size' }, `about ${fmtK(estimateTokens(d.text))} tokens`),
      )),
    ),
  );
}

/**
 * Can this seat take a prompt of `needed` tokens? Three answers, because a
 * model has three different ceilings:
 *
 *   null    - fits the window this seat is set to use, or nothing is known
 *   'raise' - too small as set, but the model was TRAINED for more, so a
 *             bigger num_ctx on this row fixes it
 *   'over'  - past what the model was trained for; no setting fixes that,
 *             and Ollama will silently truncate the prompt from the front
 *
 * The distinction matters because the two have different remedies, and the
 * old single "too big" answer sent you looking for a setting that could not
 * help. 'raise' additionally reports whether the new window would exceed the
 * model's baked-in default, which is the point where it may stop being
 * VRAM-resident and start spilling into system RAM.
 */
function fitVerdict(needed, info, overrideCtx) {
  if (!needed || !info) return null;
  const want = needed + REPLY_HEADROOM_TOKENS;
  const baked = info.numCtx ?? 4096;
  const override = Number(overrideCtx);
  const window = override > 0 ? override : baked;
  if (want <= window) return null;
  const trained = info.contextLength;
  return { kind: trained && want > trained ? 'over' : 'raise', want, window, trained, baked };
}

/*
 * Reasoning does not ride into the next turn, so it must not be counted
 * towards one. Mirrors stripThink in server/text.ts - an unclosed block runs
 * to the end, which is what a cut-off reasoning model leaves behind.
 */
function stripThinkText(text) {
  return (text ?? '').replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '');
}

/**
 * What the NEXT turn of a chat would cost, with a draft added to it.
 *
 * The status meter measures the turn already sent, which answers the question
 * one turn too late: paste a document into an 85%-full conversation and the
 * meter reports 140% afterwards, by which point Ollama has already truncated
 * from the front and taken the system prompt with it.
 *
 * Anchored on the server's own measurement of the last turn rather than
 * rebuilt here, so the history half is not a second implementation of
 * buildChatMessages that can drift from it. Only the delta is estimated: the
 * reply that arrived after that measurement, plus the draft. Returns null
 * when there is no measurement to build on - a chat with no turns yet is the
 * setup form's business, not this one.
 */
function chatTurnProjection(session, draftText, images) {
  const st = App.runState;
  if (!App.isActiveSession() || st.contextTokens === undefined || !st.contextWindow) return null;
  const draft = estimateTokens(draftText) + imagesTokens(images);
  // The last turn's measurement covers everything up to and including your
  // message; the answer it produced is carried by the NEXT turn, not that one.
  const last = session.entries.at(-1);
  const replySince = last && last.kind !== 'user' && !last.error && last.kind !== 'consolidation'
    ? estimateTokens(stripThinkText(last.text))
    : 0;
  const total = st.contextTokens + replySince + draft;
  return { draft, total, window: st.contextWindow, pct: Math.round((total / st.contextWindow) * 100) };
}

/** Fill a span with a seat's fit warning, or empty it when there is none. */
function renderFitTag(span, verdict) {
  if (!verdict) {
    span.textContent = '';
    span.className = 'fit-tag';
    span.title = '';
    return;
  }
  span.className = `fit-tag ${verdict.kind}`;
  if (verdict.kind === 'over') {
    span.textContent = `over its ${fmtK(verdict.trained)} limit`;
    span.title = `The text this seat is given needs about ${fmtK(verdict.want)} tokens including room to reply, but this model was trained for ${fmtK(verdict.trained)}. No num_ctx setting fixes that - Ollama would truncate from the front, which is where a system prompt lives.`;
    return;
  }
  span.textContent = `needs ~${fmtK(verdict.want)}`;
  const spill = verdict.want > verdict.baked
    ? ` Above its Modelfile default of ${fmtK(verdict.baked)} it may stop fitting in VRAM and spill into system RAM.`
    : '';
  // No button named here: this tag is shared by the council checklist, the
  // chat setup form and the roundtable seats, and only one of those has a Fit
  // this prompt button to point at.
  span.title = `This seat is set to ${fmtK(verdict.window)}; the text it is given needs about ${fmtK(verdict.want)} including room to reply. Raise this seat's ctx to at least that.${spill}`;
}

/**
 * The persona behind a session, but only when it actually remembers things.
 * A persona with no memories is just a system prompt, and marking those would
 * make the mark mean nothing.
 */
function rememberingPersona(session) {
  const id = session?.personaId ?? session?.config?.personaId;
  if (!id) return null;
  const p = App.personas.find((x) => x.id === id);
  return p?.memories?.length ? p : null;
}

function fmtK(n) {
  if (n === null || n === undefined) return '?';
  if (n < 1000) return String(n);
  const k = n / 1024;
  return (k >= 10 ? Math.round(k) : Math.round(k * 10) / 10) + 'k';
}

/*
 * Said only of a model that can see. Nothing marks the rest: most are text
 * only, and a server that does not state capabilities looks the same as one
 * whose model has none, so a "text only" here would sometimes be a guess.
 */
function visionMark(info) {
  return info.capabilities?.includes('vision') ? 'vision' : '';
}

/**
 * Two lines for a council row: "ctx 4k / 128k max", the configured window vs
 * trained max (null numCtx = server default), and under it what the model is.
 * On one line they pushed the row's last controls out of a normal window.
 */
function ctxLabel(info) {
  if (!info) return '';
  if (info.contextLength === null && info.numCtx === null) return visionMark(info);
  const window = info.numCtx ?? 4096;
  const dflt = info.numCtx === null ? '(default) ' : '';
  const build = [info.parameterSize, info.quantization].filter(Boolean).join(' ');
  const about = [build, visionMark(info)].filter(Boolean).join(' · ');
  return `ctx ${fmtK(window)} ${dflt}/ ${fmtK(info.contextLength)} max${about ? `\n${about}` : ''}`;
}

/*
 * Everything /api/show knows, for a hover. The picker can only carry a few
 * characters, but the answer to "why is this model behaving like that" is
 * usually one of these lines: a quantization low enough to explain lost
 * threads, a `thinking` capability that explains a turn spending its budget
 * invisibly, or a Modelfile parameter someone set months ago.
 *
 * Absent values are omitted rather than guessed - notably temperature, which
 * Ollama does not report unless a Modelfile sets it, so blank means "the
 * server default applies", never zero.
 */
function modelDetailText(endpointId, model, info) {
  if (!info) return model;
  const out = [model];
  const build = [info.parameterSize, info.quantization].filter(Boolean).join(' ');
  if (build) out.push(build);
  if (info.numCtx !== null) out.push(`num_ctx ${info.numCtx.toLocaleString()} (set in the Modelfile)`);
  else out.push('num_ctx not set - the server default applies, usually 4096');
  if (info.contextLength) out.push(`trained for ${info.contextLength.toLocaleString()} tokens`);
  if (info.capabilities?.length) out.push(`capabilities: ${info.capabilities.join(', ')}`);
  const others = Object.entries(info.params ?? {}).filter(([k]) => k !== 'num_ctx');
  if (others.length) {
    out.push('Modelfile parameters:\n' + others.map(([k, v]) => `  ${k} ${v}`).join('\n'));
  }
  return out.join('\n');
}

/** The endpoint record behind an id, or undefined once it has been deleted. */
function endpointOf(endpointId) {
  return App.config.endpoints.find((e) => e.id === endpointId);
}

/** Build a GenParams object from optional temp/ctx/max-out/reasoning values; undefined if all blank. */
function genParams(tempValue, ctxValue, maxTokensValue, reasoning) {
  const p = {};
  const t = parseFloat(tempValue);
  if (Number.isFinite(t)) p.temperature = t;
  const c = parseInt(ctxValue, 10);
  if (Number.isFinite(c) && c > 0) p.num_ctx = c;
  const m = parseInt(maxTokensValue, 10);
  if (Number.isFinite(m) && m > 0) p.maxTokens = m;
  if (['off', 'on', 'low', 'medium', 'high'].includes(reasoning)) p.reasoning = reasoning;
  return Object.keys(p).length ? p : undefined;
}

/*
 * How hard a seat's model reasons. Blank is the model's own default - what
 * every seat did before this existed - so nothing is sent unless chosen.
 *
 * The choices are the ones the model actually honours (ModelInfo.thinkChoices,
 * from /api/show), because a setting that is silently dropped is worse than no
 * setting. Measured on a 3090: gpt-oss:20b spent 110 reasoning tokens at low
 * and 1,729 at high, yet reasoned just the same with thinking off; flint and
 * LFM2.5 from Hugging Face did too, their templates having no off switch; and
 * qwen3.6:27b gave byte-identical answers at low and high. Fewer than two
 * choices means nothing to choose, and the box is hidden. Ollama endpoints
 * only: an openai-compat server has no /api/show to ask.
 *
 * source() returns [endpointId, pickerValue]; a profile resolves to its real
 * model. `watch` are the pickers whose changes should re-read the model. The
 * chosen value is kept in dataset.want, so moving a seat to a model without
 * reasoning and back again does not lose it.
 */
const REASONING_TITLE = 'How hard this model reasons before answering. Default leaves it to the model. '
  + 'Only the settings this model honours are listed.';

function reasoningInput(source, value, ...watch) {
  const sel = el('select', { class: 'reasoning-select', 'aria-label': 'Reasoning', title: REASONING_TITLE });
  sel.dataset.want = value ?? '';
  sel.addEventListener('change', () => { sel.dataset.want = sel.value; });
  sel._sync = () => {
    const [endpointId, pickerValue] = source();
    const real = profileFor(endpointId, pickerValue)?.model ?? pickerValue;
    const info = endpointOf(endpointId)?.kind === 'ollama' && real ? App.modelInfo(endpointId, real) : null;
    const want = sel.dataset.want ?? '';
    const choices = info?.thinkChoices ?? [];
    if (choices.length < 2) {
      // Nothing to choose: the model does not think, or honours one setting
      // only. Hidden by visibility, not display, so a grid row keeps its columns.
      sel.replaceChildren(el('option', { value: '' }, 'reasoning: default'));
      sel.disabled = true;
      sel.style.visibility = 'hidden';
      return;
    }
    const opts = [['', 'reasoning: default'], ...choices.map((v) => [v, `reasoning: ${v}`])];
    sel.replaceChildren(...opts.map(([v, label]) => el('option', { value: v }, label)));
    sel.value = opts.some(([v]) => v === want) ? want : '';
    sel.title = REASONING_TITLE + (info.thinkDefault ? ` This model's default: ${info.thinkDefault}.` : '');
    sel.disabled = false;
    sel.style.visibility = '';
  };
  for (const w of watch) w?.addEventListener('change', () => sel._sync());
  sel._sync();
  return sel;
}

/** A seat's reasoning choice, or '' when its model offers none. */
function reasoningValue(sel) {
  return sel && !sel.disabled ? sel.value : '';
}

/** Put a stored choice back into a box, after its seat's model is set. */
function setReasoning(sel, value) {
  if (!sel) return;
  sel.dataset.want = value ?? '';
  sel._sync();
}

// Model details land after the rows are drawn; every reasoning box re-reads.
document.addEventListener('model-info-loaded', () => {
  for (const sel of document.querySelectorAll('select.reasoning-select')) sel._sync?.();
});

/*
 * A ceiling on how much this seat may generate. Every provider honours it -
 * Ollama as num_predict, the rest as max_tokens - but the reason it is worth
 * typing differs: on your own box a rambling model costs you time, on a
 * metered API it costs money, and a council seat with no ceiling is an open
 * tab. Blank means the provider's own default.
 */
function maxTokensInput(value) {
  const input = el('input', { type: 'number', step: '256', min: '1', placeholder: 'max out',
    title: 'Maximum tokens this seat may generate in one turn. Blank = the server default, '
      + 'which is usually what you want here.\n\n'
      + 'Everything this app talks to is your own hardware, so a long answer costs you seconds - '
      + 'while a cap set too low can silence a model completely. The cap covers REASONING: these '
      + 'models routinely spend 90% of a turn thinking, by an amount that varies several-fold '
      + 'between runs of the same prompt, so a number that worked yesterday can produce an empty '
      + 'answer today. Set it only when you deliberately want turns cut short.' });
  if (value !== undefined && value !== null) input.value = value;
  return input;
}

/*
 * Show a control only for Ollama endpoints.
 *
 * num_ctx is an Ollama option and does nothing anywhere else, but the input
 * rendered for every seat regardless - so on an Anthropic or Gemini seat it
 * read as a context control that silently did nothing, tooltip cheerfully
 * explaining about VRAM. Same reasoning as keep_alive and the ON THE BOX
 * panel, which were hidden by kind when cloud endpoints arrived; this one was
 * missed.
 *
 * `source` is either an endpoint <select> (re-checked whenever it changes) or
 * a fixed endpoint id for rows whose endpoint cannot change. `idOf` reads the
 * id out of the select for the pickers that encode "endpointId|model".
 *
 * Returns sync(): call it after the select's options are filled in. Several of
 * these selects are populated asynchronously AFTER the row is built, so the
 * first check runs against an empty value, and filling options programmatically
 * fires no change event to correct it.
 */
function ollamaOnly(node, source, idOf) {
  const read = () => (typeof source === 'string' ? source : idOf ? idOf(source) : source.value);
  const sync = () => node.classList.toggle('hidden', endpointOf(read())?.kind !== 'ollama');
  if (typeof source !== 'string') source.addEventListener('change', sync);
  sync();
  return sync;
}


/** num_ctx input used by every seat/stage row. */
function ctxInput(value) {
  const input = el('input', { type: 'number', step: '1024', min: '512', placeholder: 'ctx',
    title: 'num_ctx - context window in tokens for this seat. Blank = Modelfile / Ollama default. Bigger costs VRAM (KV cache).' });
  if (value !== undefined && value !== null) input.value = value;
  return input;
}

/** Display name for a model: the endpoint's alias when one is set, else the id. */
function modelLabel(endpointId, model) {
  const ep = App.config.endpoints.find((e) => e.id === endpointId);
  return ep?.aliases?.[model] || model;
}

/*
 * Which box a turn ran on, for telling apart two that serve the same model.
 *
 * Empty with a single endpoint, where it would put the same word on every
 * bubble. Screen only: exports and prompts never carry it, because the models
 * have no use for it and a transcript you share should not name your machines.
 */
function hostName(endpointId) {
  return App.config.endpoints.length > 1 ? endpointOf(endpointId)?.name ?? '' : '';
}

/** The host an entry ran on: recorded with it, or read off its seat for a turn older than that. */
function hostOf(session, entry) {
  if (App.config.endpoints.length < 2 || !entry.model) return '';
  if (entry.host) return entry.host;
  const c = session.config ?? {};
  const seat = session.mode === 'roundtable' ? c.participants?.find((p) => p.id === entry.participantId)
    : session.mode === 'pipeline' ? c.stages?.[entry.memberIndex]
      : session.mode === 'chat' ? (entry.kind === 'consolidation' ? null : c)
        : entry.kind === 'consolidation' ? c.consolidator : c.members?.[entry.memberIndex];
  // The seat must still hold the model that answered. A consolidator can be
  // swapped and run again, and a guess here would name the wrong machine.
  return seat?.model === entry.model ? hostName(seat.endpointId) : '';
}

/** "workshop-box · model" as nodes, the host quieter; just the model when there is no host to name. */
function hostedModel(host, model) {
  return host ? [el('span', { class: 'host-tag' }, `${host} · `), model] : [model];
}

/**
 * "Response B - " ahead of a council member whose consolidator was given letters
 * for names, because its synthesis says "Response B" and somebody has to know
 * which model that was. The same rule as hiddenName in server/council.ts.
 */
function letterPrefix(session, memberIndex) {
  if (session.mode !== 'council' || memberIndex === undefined || memberIndex < 0) return '';
  if (!session.config?.hideModelNames && !session.entries.some((e) => e.namesHidden)) return '';
  return `Response ${memberIndex < 26 ? String.fromCharCode(65 + memberIndex) : memberIndex + 1} - `;
}

/** The two hide-model-names boxes: one reading, one caveat. */
function hideNamesBox(label, title) {
  const box = el('input', { type: 'checkbox' });
  return { box, label: el('label', {
    title: `${title} You still see the real names. A model can still give itself away in what it writes.`,
  }, box, ` ${label}`) };
}

/**
 * Picker-ready [{id, label}] sorted by display name - which is the point of
 * aliases: rename "qwen3-coder:30b" to "Alibaba qwen3-coder" and it files
 * under A, exactly where you will look for it.
 */
/*
 * Saved model variations for an endpoint. A profile is the same weights under
 * another name with its own parameters - usually a smaller num_ctx, because
 * the right window is not one number: a model alone on the card wants
 * everything it can hold, and the same model in a five-way council wants a
 * fraction so the others stay resident beside it.
 */
function profilesOf(endpointId) {
  return endpointOf(endpointId)?.profiles ?? [];
}

/** The picker value for a profile. Prefixed so it cannot collide with a model id. */
function profileValue(p) {
  return `profile:${p.id}`;
}

function profileFor(endpointId, pickerValue) {
  if (typeof pickerValue !== 'string' || !pickerValue.startsWith('profile:')) return null;
  const id = pickerValue.slice('profile:'.length);
  return profilesOf(endpointId).find((p) => p.id === id) ?? null;
}

/*
 * Turn a picker value plus whatever the seat's own boxes say into the model and
 * params a config should carry.
 *
 * Resolved HERE, at setup, and never stored: a session records the real model
 * and the real numbers, so deleting a profile cannot strand a transcript and an
 * exported session needs no config to be readable. The seat's own boxes win,
 * because a profile is a starting point rather than a lock - typing 8192 into a
 * seat wearing a 64k profile means 8192.
 */
function seatFrom(endpointId, pickerValue, params) {
  const prof = profileFor(endpointId, pickerValue);
  if (!prof) return { model: pickerValue, params };
  const merged = { ...(prof.params ?? {}), ...(params ?? {}) };
  return { model: prof.model, params: Object.keys(merged).length ? merged : undefined };
}

/**
 * Pickable entries for an endpoint: its real models, plus any profiles, sorted
 * together so a profile sits wherever its name puts it rather than in a
 * second-class group at the bottom.
 */
function displayModels(endpointId, models) {
  const real = models.map((id) => ({ id, label: modelLabel(endpointId, id) }));
  const profs = profilesOf(endpointId)
    .filter((p) => models.includes(p.model))
    .map((p) => ({ id: profileValue(p), label: p.name, profile: p }));
  return [...real, ...profs]
    .sort((a, b) => a.label.toLowerCase().localeCompare(b.label.toLowerCase()));
}

/** Standard picker option: alias + ctx suffix; the real id in the tooltip. */
function modelOption(endpointId, m) {
  /*
   * A profile has no /api/show entry of its own - it is a saved variation on a
   * real model - so the info is looked up under the model it wraps, and the
   * window shown is the profile's own rather than the model's baked default.
   * Showing the baked number beside a profile named for its smaller window is
   * the one thing that would make profiles actively confusing.
   */
  const realId = m.profile ? m.profile.model : m.id;
  const info = App.modelInfo(endpointId, realId);
  const shown = m.profile
    ? { ...(info ?? {}), numCtx: m.profile.params?.num_ctx ?? info?.numCtx ?? null }
    : info;
  return el('option', {
    value: m.id,
    // The detail text opens with the real id, so it also covers what the old
    // alias-only tooltip was for: seeing what a renamed model really is.
    title: (m.profile ? `profile of ${realId}
` : '') + modelDetailText(endpointId, realId, info),
  }, m.label + ctxSuffix(shown));
}

/** Short select-option suffix: " - 4k ctx" (marks server-default windows with *) */
function ctxSuffix(info) {
  if (!info) return '';
  if (info.contextLength === null && info.numCtx === null) return visionMark(info) && ' - vision';
  // Quantization earns its place in the option text: it is the single field
  // most likely to explain a model that reads as dumber than its size.
  const q = info.quantization ? ` ${info.quantization}` : '';
  return ` - ${fmtK(info.numCtx ?? 4096)}${info.numCtx === null ? '*' : ''} ctx${q}${visionMark(info) && ' · vision'}`;
}

/** Span that shows a model's context info; fills in when /api/show data lands. */
function ctxTag(endpointId, model, overrideNumCtx) {
  /*
   * overrideNumCtx is for a profile seat. /api/show only knows the real model,
   * so the trained maximum and quantization must be looked up under it - but
   * the CONFIGURED window shown has to be the profile's, or a seat named
   * "(council 16k)" advertises the model's baked 68k right beside its own ctx
   * box reading 16384, and contradicts itself.
   *
   * data-ctx-for is dropped when overriding, because fillCtxTags refreshes
   * these from the model's info as /api/show lands and would overwrite the
   * override moments after it was set.
   */
  const span = el('span', {
    class: 'ctx-tag',
    dataset: overrideNumCtx ? {} : { ctxFor: `${endpointId}|${model}` },
    title: 'configured window / trained maximum ("default" = Ollama server default, usually 4k). '
      + '"vision" = it can be shown images',
  });
  const info = App.modelInfo(endpointId, model);
  if (info) span.textContent = ctxLabel(overrideNumCtx ? { ...info, numCtx: overrideNumCtx } : info);
  return span;
}

function fillCtxTags() {
  for (const node of document.querySelectorAll('[data-ctx-for]')) {
    const sep = node.dataset.ctxFor.indexOf('|');
    const info = App.modelInfo(node.dataset.ctxFor.slice(0, sep), node.dataset.ctxFor.slice(sep + 1));
    if (info) node.textContent = ctxLabel(info);
  }
}
document.addEventListener('model-info-loaded', fillCtxTags);

/**
 * Why a turn is not a finished answer, or null when it is.
 *
 * One wording for every view. A council renders this as a pill in the card
 * header and a roundtable as a tag on the speaker line, and the two saying
 * different things about the same entry is how a reader learns to distrust
 * both.
 */
function unfinishedReason(entry) {
  // Says what "kept" means. The old label was just "partial output kept",
  // which read as "kept, so it still counts" - and in half the modes it did
  // and in half it did not. It is kept to read, copy and continue; it is not
  // handed to later turns as though it were a finished answer.
  if (entry.error === 'cancelled') {
    return {
      label: 'cancelled',
      title: 'Stopped part-way. The partial text is kept here to read, copy or continue, but it is not sent as context to later turns.',
      // How far it got is often why it was stopped - a model reasoning at
      // length towards the end of its window - so it is shown, estimated.
      withStats: true,
    };
  }
  /*
   * Skip used to fall through to the green "done" pill, so a member abandoned
   * part-way read exactly like one that finished - with "? tok" beside it.
   */
  if (entry.error === 'skipped') {
    return {
      label: 'skipped',
      title: 'Skipped part-way so the rest of the council could answer. The partial text is kept here to read and copy; the consolidator is told this member was skipped and does not see it.',
      withStats: true,
    };
  }
  // Stopped by the server, not by you - so it says what it saw. See
  // server/loopwatch.ts for the measure.
  if (entry.error === 'looping') {
    return {
      label: 'repeating',
      title: 'Stopped because its reasoning had started repeating itself: the last 16,000 characters were compressing to a small fraction of their size, and stayed that way. The text is kept here to read and copy; it is not sent as context to later turns, and a consolidator is told this member was stopped.',
      withStats: true,
    };
  }
  /*
   * A turn that stopped short is not a finished one, however ordinary the text
   * looks. It used to take the same green 'done' pill as a complete answer, so
   * a model that hit its output cap or died mid-stream was indistinguishable
   * on screen from one that finished - the transcript said the consolidator
   * had been told, and the reader had not.
   */
  if (entry.truncated) {
    return {
      label: 'incomplete',
      // The error text when there is one names the ending: a dropped stream
      // reads differently from a budget that ran out, and the difference is
      // the whole diagnosis.
      title: `${entry.error ?? 'Stopped at its output limit'}. The partial text is kept here to read and copy, but it is not sent as context to later turns.`,
      // How far it got is the first thing you want to know, and it is what a
      // raised max out has to be measured against.
      withStats: true,
    };
  }
  return null;
}

/**
 * Status for a card entry as a pill (shape + colour, per the suite's rule that
 * state must survive a colour-blind reader), plus monospace stats when done.
 */
function entryStatus(entry, complete) {
  if (entry.kind === 'error') {
    return [el('span', { class: 'sev crit', title: entry.error || 'error' }, 'error')];
  }
  // Ahead of the streaming check on purpose: a cancelled turn must read as
  // cancelled rather than as still running. Truncation is only ever set once
  // the stream has ended, so it is unaffected by the order.
  const unfinished = unfinishedReason(entry);
  if (unfinished) {
    const out = [el('span', { class: 'sev warn', title: unfinished.title }, unfinished.label)];
    const st = unfinished.withStats ? statsLine(entry.stats, entry.text) : null;
    if (st) out.push(el('span', { class: 'stats', title: statsTitle(entry.stats) }, st));
    return out;
  }
  if (!complete) return [livePill(entry)];
  const out = [el('span', { class: 'badge ok' }, 'done')];
  const s = statsLine(entry.stats, entry.text);
  if (s) out.push(el('span', { class: 'stats', title: statsTitle(entry.stats) }, s));
  return out;
}

/**
 * A fold that runs one model over a whole transcript: the roundtable's judge,
 * the chat's summariser, a persona's memory compactor. One builder so the
 * three cannot drift apart in what they offer - endpoint, model, window, cap,
 * an editable template, a run button - while each says its own words.
 *
 * `templates` is [{ key, name }] naming preset fields. More than one draws a
 * picker; one draws none. Either way an edit is SAVED back to that preset on
 * blur, because these templates are the kind you tune once and then want
 * every time - retyping a distillation prompt for the eighth document is the
 * friction this exists to remove.
 *
 * onRun(endpointId, model, template, params) does the work. It is awaited so
 * a failure lands in an alert rather than nowhere, and the button is held
 * down meanwhile so a slow server cannot collect two clicks.
 */
function judgeSection({ summary, modelLabel, templateLabel, templates, template, runLabel, roomHint, onRun, seat, onSeat, open = false }) {
  // Single-template callers pass a literal string; normalise to the list form.
  const list = templates ?? [{ key: null, name: '', fallback: template ?? '' }];
  const endpointSel = el('select', {}, ...App.config.endpoints.map((ep) => el('option', { value: ep.id }, ep.name)));
  const modelSel = el('select', {});
  // A remembered seat (a preset's summariser) is preselected, so the
  // combination you settled on is the one already in the boxes.
  if (seat?.endpointId && [...endpointSel.options].some((o) => o.value === seat.endpointId)) {
    endpointSel.value = seat.endpointId;
  }
  const fillModels = async () => {
    modelSel.replaceChildren(el('option', {}, 'loading…'));
    try {
      const epId = endpointSel.value;
      const models = await App.loadModels(epId);
      await App.loadModelInfo(epId).catch(() => {});
      modelSel.replaceChildren(...displayModels(epId, models).map((m) => modelOption(epId, m)));
      if (seat?.model && models.includes(seat.model)) modelSel.value = seat.model;
    } catch {
      modelSel.replaceChildren(el('option', {}, 'error'));
    }
  };
  if (App.config.endpoints.length) fillModels();
  endpointSel.onchange = fillModels;
  const textOf = (t) => (t.key ? App.presets[t.key] : undefined) ?? t.fallback ?? '';
  let current = list[0];
  const templateEl = el('textarea', { rows: 6 }, textOf(current));
  const savedNote = el('span', { class: 'muted' });
  const persist = async () => {
    if (!current.key || templateEl.value === textOf(current)) return;
    App.presets = { ...App.presets, [current.key]: templateEl.value };
    try {
      await Api.putPresets(App.presets);
      savedNote.textContent = 'saved';
      setTimeout(() => { savedNote.textContent = ''; }, 1400);
    } catch (e) {
      savedNote.textContent = `not saved: ${e.message}`;
    }
  };
  // On blur, not per keystroke: one write when you stop typing, not one per
  // character. 'change' on a textarea fires exactly there.
  templateEl.addEventListener('change', persist);
  const templateSel = list.length > 1
    ? el('select', {}, ...list.map((t, i) => el('option', { value: String(i) }, t.name)))
    : null;
  if (templateSel) {
    templateSel.onchange = async () => {
      await persist(); // do not lose an edit by switching away from it
      current = list[Number(templateSel.value)];
      templateEl.value = textOf(current);
    };
  }
  const ctxEl = ctxInput();
  const maxOutEl = maxTokensInput();
  ollamaOnly(ctxEl, endpointSel); // filled at construction, no re-sync
  const runBtn = el('button', { class: 'primary', onclick: async () => {
    if (!modelSel.value) return;
    runBtn.disabled = true;
    try {
      await persist(); // running is as good a moment to keep an edit as blurring
      const params = genParams(undefined, ctxEl.value, maxOutEl.value);
      await onRun(endpointSel.value, modelSel.value, templateEl.value, params);
      // Learned from use rather than configured: the summariser you actually
      // ran becomes the one this preset offers next time.
      await onSeat?.({ endpointId: endpointSel.value, model: modelSel.value, params });
    } catch (e) {
      alert(e.message);
    } finally {
      runBtn.disabled = false;
    }
  } }, runLabel);
  const details = el('details', { style: 'margin-bottom: 10px' },
    el('summary', {}, summary),
    el('div', { class: 'col' },
      el('div', { class: 'row' },
        el('label', {}, modelLabel), endpointSel, modelSel, ctxEl, maxOutEl,
        roomHint ? el('span', { class: 'muted', title: roomHint }, '⟵ give it room') : null,
      ),
      el('div', { class: 'row' },
        el('label', {}, templateLabel),
        templateSel,
        savedNote,
      ),
      templateEl,
      el('div', { class: 'row' }, runBtn),
    ),
  );
  if (open) details.open = true;
  return details;
}

/**
 * "Remember" on a consolidation entry, in any mode. Opens inline to a persona
 * picker rather than saving on the click, because which persona should carry
 * the memory IS the decision, and a default would make it for you. The two
 * outcomes are spelled as verbs - Append, or Erase & replace - because a
 * checkbox called "replace existing" read as ambiguous between them, and the
 * wrong guess is destructive. A compaction session still preselects the
 * persona being compacted; the verbs stay the same.
 */
function saveMemoryButton(session, entry) {
  const wrap = el('span', { class: 'row', style: 'gap: 6px' });
  const compacting = session.config?.compactsPersonaId;
  /*
   * The summariser said there was nothing worth keeping. Say so where the
   * button would be rather than offering one that the server will refuse -
   * and never store the sentence, which is how a persona ended up
   * remembering commentary about summarising instead of facts.
   */
  const body = stripThinkText(entry.text).trim();
  if (body.length <= 120 && /NOTHING NEW/i.test(body)) {
    wrap.append(el('span', { class: 'muted', title: 'The summariser found nothing in this conversation worth adding to the memory.' },
      'nothing to remember'));
    return wrap;
  }
  const open = () => {
    if (!App.personas.length) { alert('No personas yet - add one in Settings first.'); return; }
    const personaSel = el('select', {}, ...App.personas.map((p) =>
      el('option', { value: p.id }, `${p.name}${p.memories?.length ? ` (${p.memories.length})` : ''}`)));
    if (compacting && App.personas.some((p) => p.id === compacting)) personaSel.value = compacting;
    const save = async (replaceAll, force) => {
      try {
        const persona = await Api.saveMemory(personaSel.value, session.id, entry.id, replaceAll, force);
        const i = App.personas.findIndex((p) => p.id === persona.id);
        if (i >= 0) App.personas[i] = persona; else App.personas.push(persona);
        const n = persona.memories?.length ?? 0;
        wrap.replaceChildren(el('span', { class: 'muted' }, `remembered by ${persona.name} (${n} ${n === 1 ? 'memory' : 'memories'})`));
      } catch (e) {
        /*
         * A near-duplicate is refused with 409 rather than saved quietly,
         * because it usually means the summariser echoed a memory instead of
         * reading the conversation. Offered rather than blocked: sometimes two
         * conversations really do cover the same ground.
         */
        if (e.status === 409 && !force) {
          wrap.replaceChildren(
            el('span', { class: 'fit-tag raise' }, e.message),
            el('button', { class: 'mini', onclick: () => save(replaceAll, true) }, 'Save anyway'),
            el('button', { class: 'mini', onclick: () => wrap.replaceChildren(btn) }, 'Cancel'),
          );
          return;
        }
        alert(e.message);
      }
    };
    wrap.replaceChildren(
      personaSel,
      el('button', { class: 'mini primary', title: 'Add this to what the persona already remembers.', onclick: () => save(false) }, 'Append'),
      el('button', { class: 'mini danger', title: 'Forget everything this persona already remembers and keep only this.', onclick: () => save(true) }, 'Erase & replace'),
      el('button', { class: 'mini', onclick: () => wrap.replaceChildren(btn) }, 'Cancel'),
    );
  };
  const btn = el('button', {
    class: 'mini',
    title: 'Attach this text to a persona as something it remembers in later conversations.',
    onclick: open,
  }, 'Remember ▾');
  wrap.append(btn);
  return wrap;
}

/**
 * Append a freshly saved preset to its picker and select it, so saving is
 * visibly confirmed instead of only showing up after a remount.
 */
function addPresetOption(sel, id, name) {
  if (!sel) return;
  sel.append(el('option', { value: id }, name));
  sel.value = id;
}

/**
 * Save a preset, overwriting any preset of the same name - which is how you
 * FIX one: load it, correct the mistake, save under the same name. Before
 * this, presets were write-once; a wrong model choice was permanent.
 *
 * Server-first on purpose: the new list is PUT before local state or the
 * picker change, so a failed write leaves everything - data and UI - exactly
 * as it was, with no rollback bookkeeping.
 *
 * entryBody is the preset minus id/name (councils and roundtables carry
 * {config}, pipelines carry {stages}).
 */
async function savePresetNamed(listKey, sel, idPrefix, entryBody) {
  const list = App.presets[listKey] ?? [];
  const selected = list.find((p) => p.id === sel?.value);
  const name = (prompt('Preset name (an existing name overwrites that preset):', selected?.name ?? '') ?? '').trim();
  if (!name) return;
  const existing = list.find((p) => p.name.toLowerCase() === name.toLowerCase());
  const entry = existing
    ? { ...existing, ...entryBody, name }
    : { id: idPrefix + Date.now().toString(36), name, ...entryBody };
  const newList = existing ? list.map((p) => (p === existing ? entry : p)) : [...list, entry];
  try {
    await Api.putPresets({ ...App.presets, [listKey]: newList });
  } catch (e) {
    alert(e.message);
    return;
  }
  App.presets[listKey] = newList;
  if (existing) {
    const opt = [...sel.options].find((o) => o.value === entry.id);
    if (opt) opt.textContent = name; // renamed casing follows the save
    sel.value = entry.id;
  } else {
    addPresetOption(sel, entry.id, name);
  }
}

/** Delete button for a preset picker: removes whatever is selected in it. */
function presetDeleteButton(getSel, listKey) {
  return el('button', { class: 'mini danger', title: 'Delete the selected preset', onclick: async () => {
    const sel = getSel();
    const list = App.presets[listKey] ?? [];
    const p = list.find((x) => x.id === sel?.value);
    if (!p) { alert('Pick a preset in the dropdown first.'); return; }
    if (!confirm(`Delete preset "${p.name}"?`)) return;
    const newList = list.filter((x) => x.id !== p.id);
    try {
      await Api.putPresets({ ...App.presets, [listKey]: newList });
    } catch (e) {
      alert(e.message);
      return;
    }
    App.presets[listKey] = newList;
    [...sel.options].find((o) => o.value === p.id)?.remove();
    sel.value = '';
  } }, '✕');
}

/*
 * Enter-key policy, applied everywhere so the same gesture never means two
 * things:
 *   A. single-line <input>  -> Enter runs the nearest action (web-wide form
 *      convention). onEnterSubmit.
 *   B. compose textarea with ONE action -> Enter sends, Shift+Enter makes a
 *      newline (chat convention). onEnterSend.
 *   C. long-form textarea (prompts, scenarios, personas, templates) ->
 *      Enter is always a newline. No handler at all; these are documents.
 * The roundtable inject box is deliberately left on C despite being a
 * compose box: it has two destinations (Narrator and User), so Enter cannot
 * pick one, and guessing wrong is worse than asking for a click.
 */
function onEnterSubmit(inputs, action) {
  for (const input of inputs) {
    if (!input) continue;
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        action();
      }
    });
  }
}

function onEnterSend(textarea, action) {
  textarea.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      action();
    }
  });
}

/*
 * Which ballot option did this answer land on? Mirrors pickOption() in
 * server/vote.ts, deliberately: the server's copy is what exports and any
 * future API consumer use, and this one lets the tally bars fill in live as
 * each member finishes rather than after a refresh.
 *
 * The word boundaries are the whole trick. Substring matching counts "I would
 * rather not commit" as a vote for "No", and once you notice that you also
 * notice "know", "nothing" and "cannot". Read from the end, because a model
 * thinking out loud names several options before committing to one.
 */
function pickBallotOption(text, options) {
  if (!text || !text.trim()) return null;
  const ranked = [...options].sort((a, b) => b.length - a.length);
  let best = null;
  for (const option of ranked) {
    const trimmed = option.trim();
    if (!trimmed) continue;
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lead = /^\w/.test(trimmed) ? '\\b' : '';
    const trail = /\w$/.test(trimmed) ? '\\b' : '';
    const re = new RegExp(lead + escaped + trail, 'gi');
    let at = -1;
    for (const m of text.matchAll(re)) at = m.index;
    if (at === -1) continue;
    if (!best || at > best.at) best = { option, at };
  }
  return best ? best.option : null;
}

/*
 * Resume, wherever it is needed. It began as one button in the session
 * header, which is exactly the wrong place for it: a stopped 8k-token chat
 * reopens scrolled to the bottom, where the fixed bottom bar was spending its
 * permanently-visible position on a note telling you to scroll up and find
 * this button. The bar now holds the button itself; the note was directions
 * to it.
 */
function resumeButton(sessionId) {
  return el('button', { class: 'primary', onclick: async () => {
    try {
      await Api.resumeSession(sessionId);
      await openSession(sessionId);
    } catch (err) { alert(err.message); }
  } }, 'Resume');
}

function copyButton(getText) {
  return el('button', { class: 'mini', title: 'copy text', onclick: (ev) => {
    navigator.clipboard.writeText(getText()).then(() => {
      ev.target.textContent = '✓';
      setTimeout(() => (ev.target.textContent = 'copy'), 1200);
    });
  } }, 'copy');
}

function renameButton(sessionId, getTitle, onRenamed) {
  return el('button', { class: 'mini', title: 'rename session', onclick: async () => {
    const title = prompt('Session title:', getTitle());
    if (!title?.trim()) return;
    try {
      await Api.renameSession(sessionId, title.trim());
      onRenamed(title.trim());
      renderSessionList();
    } catch (err) { alert(err.message); }
  } }, '✎');
}

/**
 * Open a blank setup form for this session's mode, pre-filled from its stored
 * config. Nothing about the original session changes.
 *
 * Without this, realising you want one different model or a slightly reworded
 * scenario after starting an eight-participant roundtable means rebuilding the
 * whole thing by hand, because presets are only useful if you thought to save
 * one first. The setup forms already know how to load a preset, so a session's
 * config is fed through the same path.
 */
async function cloneSession(sessionId) {
  // Re-read rather than trusting the session object the header closed over at
  // mount time. Re-running consolidation on a different engine rewrites the
  // stored config, and a clone taken from the stale copy silently reproduces
  // the engine that already failed.
  const session = await Api.getSession(sessionId);
  const view = viewForSession(session);
  App.session = null;
  if (view === 'council') Council.mount(null);
  else if (view === 'roundtable') Roundtable.mount(null);
  else if (view === 'pipeline') Pipeline.mount(null);
  else if (view === 'chat') Chat.mount(null);
  else throw new Error(`cannot clone a ${session.mode} session`);
  showView(view);
  renderSessionList();

  const target = view === 'council' ? Council
    : view === 'roundtable' ? Roundtable
    : view === 'pipeline' ? Pipeline : Chat;
  /*
   * A council keeps its prompt in CouncilConfig, so cloning one carries the
   * question across for free. A chat's opening message is not a declared field
   * of ChatConfig - startChat persists the request body verbatim, so a stray
   * `message` is usually present, but nothing in the type says it must be and
   * nothing maintains it. The transcript is the record that is actually kept,
   * so read that and treat the stray field only as a fallback for a chat that
   * was started and never sent.
   *
   * The FIRST user entry specifically: that is what the setup form asks for,
   * and the analogue of the council prompt. Later turns belong to the
   * conversation that already happened, not to a new one being set up.
   */
  const asked = session.entries?.find((e) => e.kind === 'user');
  const firstMessage = view === 'chat' ? (asked?.text ?? session.config?.message) : undefined;
  // The images come along as if attached again here: the clone will have its
  // own copies, and goes on working after this session is deleted.
  await target.applyConfig(session.config, firstMessage, await imagesFromEntry(sessionId, asked));
}

function cloneButton(session) {
  return el('button', {
    title: 'Open a new setup pre-filled from this session, to tweak and re-run',
    onclick: () => cloneSession(session.id).catch((err) => alert(err.message)),
  }, 'Clone to new');
}

/**
 * Branch a session at one entry into a new one.
 *
 * Reroll and "re-run from here" both destroy what was there. Forking keeps both
 * readings, which is what you actually want when a roundtable takes an
 * interesting wrong turn: you want to try the other path without losing this one.
 */
function forkButton(sessionId, entryId) {
  return el('button', {
    class: 'mini',
    title: 'Copy this session up to here into a new one and continue from there',
    onclick: async (ev) => {
      ev.stopPropagation();
      try {
        const { sessionId: forked } = await Api.forkSession(sessionId, entryId);
        await openSession(forked);
        renderSessionList();
      } catch (err) { alert(err.message); }
    },
  }, 'fork');
}

/*
 * Run an action that needs the box, offering to clear it if something else of
 * yours is holding it.
 *
 * Starting anything while a run is parked returns "the box is busy" and, before
 * this, no way forward from the message - you had to know that Stop lived in
 * another view. The confirm is deliberate rather than automatic: stopping is
 * destructive to whatever is mid-flight, so it stays a decision.
 */
/*
 * Drafts that survive a re-render.
 *
 * The compose bar, the roundtable gate bar and the council follow-up band are
 * rebuilt with replaceChildren on EVERY state event - and a state event arrives
 * from a second tab, from an SSE reconnect, and after every turn. So a
 * half-typed message, inject or follow-up was silently destroyed by something
 * the user did not do. Keeping the text in a map keyed per field means the
 * rebuild is free to throw the DOM away.
 *
 * clearDraft is called on a successful submit - not on rebuild - so the box
 * only empties when the text actually went somewhere.
 */
const drafts = new Map();

const draftCarets = new Map();
let draftFocused = null; // key of the field the user was last typing in

/**
 * Wire an input/textarea to a draft key: restores on create, records on input.
 *
 * Restoring the caret and the focus matters as much as restoring the text. A
 * rebuild detaches the node you are typing in, which drops focus to <body> - so
 * keeping the text but not the focus just means the next dozen keystrokes go
 * nowhere, which is harder to notice than losing the text outright.
 */
function keepDraft(key, node) {
  const caretable = !!node.setSelectionRange && node.type !== 'number';
  const saved = drafts.get(key);
  if (saved !== undefined && saved !== '') {
    node.value = saved;
    if (caretable) {
      const at = draftCarets.get(key) ?? node.value.length;
      try { node.setSelectionRange(at, at); } catch {}
    }
  }
  node.addEventListener('input', () => {
    drafts.set(key, node.value);
    if (caretable) draftCarets.set(key, node.selectionStart);
    // Keys carry a session id so a draft cannot surface in the wrong
    // conversation, which means they accumulate as you browse. Map keeps
    // insertion order, so dropping from the front discards the least recently
    // started draft - far more than anyone has open at once.
    while (drafts.size > 24) {
      const oldest = drafts.keys().next().value;
      drafts.delete(oldest);
      draftCarets.delete(oldest);
    }
  });
  node.addEventListener('focus', () => { draftFocused = key; });
  /*
   * Only a user-driven blur means they left the field; a blur caused by the
   * rebuild ripping the node out must NOT clear the flag, or the replacement
   * field will not know to take the focus back.
   *
   * The check is deferred because the two are indistinguishable at blur time -
   * Chrome dispatches blur during removal while the node still reports
   * isConnected true. One turn of the event loop later a removed node is
   * plainly disconnected. setTimeout rather than a microtask so it lands after
   * the replacement's refocus below.
   */
  node.addEventListener('blur', () => {
    setTimeout(() => {
      if (draftFocused === key && node.isConnected) draftFocused = null;
    }, 0);
  });

  if (draftFocused === key) {
    // Deferred because keepDraft runs while the node is still detached, and
    // focus() on a detached node does nothing. The whole render is synchronous,
    // so by the time microtasks run the node is in the document.
    queueMicrotask(() => {
      if (!node.isConnected) return;
      const a = document.activeElement;
      if (a && a !== document.body) return; // they moved on; do not yank them back
      node.focus();
      if (caretable) {
        const at = draftCarets.get(key) ?? node.value.length;
        try { node.setSelectionRange(at, at); } catch {}
      }
    });
  }
  return node;
}

function clearDraft(key) {
  drafts.delete(key);
  draftCarets.delete(key);
  if (draftFocused === key) draftFocused = null;
}

/**
 * Focus without stealing it. A rebuild that unconditionally focused its own box
 * pulled the caret out of whatever the user was actually typing in - including
 * a field in a different panel. If something focusable is still focused, leave
 * it alone; if the old node was just detached, activeElement falls back to body
 * and focusing is the right move.
 */
function focusIfIdle(node) {
  const a = document.activeElement;
  if (!a || a === document.body) node.focus();
}

/*
 * Run an async click handler at most once at a time.
 *
 * The server-side race that let a double Enter start two generations is fixed,
 * but the client should not be sending the second request at all: without this,
 * a double-click on Send / Step / Reroll / Speak / inject either duplicated an
 * entry or produced a "a generation is already running" alert for something the
 * user only meant to do once. Keyed per call site, so two different buttons do
 * not block each other.
 */
const inFlight = new Set();
async function once(key, action) {
  if (inFlight.has(key)) return undefined;
  inFlight.add(key);
  try {
    return await action();
  } finally {
    inFlight.delete(key);
  }
}

async function withBoxFree(action) {
  try {
    return await action();
  } catch (err) {
    const message = err.message || '';
    /*
     * Only offer the takeover for a run this user owns. The prompt used to fire
     * for ANOTHER user's generation too, promising to stop something the server
     * would refuse - confirming then produced a raw "running another user's
     * session" alert. The server now words those two cases differently.
     */
    if (/another user/i.test(message)) throw err;
    if (!/box is busy|already running/i.test(message)) throw err;
    if (!confirm('The box is busy with your current run.\n\nStop it and continue?')) return undefined;
    await Api.stopRun();
    return await action();
  }
}

/** Comma-separated tag editor for a session header. */
function tagEditor(session, onChanged) {
  const shown = () => (session.tags?.length ? session.tags.join(', ') : '');
  const label = el('span', { class: 'muted' }, shown() || 'no tags');
  return el('span', { class: 'row' },
    label,
    el('button', { class: 'mini', title: 'Tags group sessions in the sidebar', onclick: async () => {
      const next = prompt('Tags for this session (comma separated):', shown());
      if (next === null) return;
      const tags = next.split(',').map((t) => t.trim()).filter(Boolean);
      try {
        await Api.setTags(session.id, tags);
        session.tags = tags.length ? tags : undefined;
        label.textContent = shown() || 'no tags';
        renderSessionList();
        onChanged?.(tags);
      } catch (err) { alert(err.message); }
    } }, 'tags'),
  );
}

/**
 * Import a session exported from another instance. Reads the file in the
 * browser and posts the parsed object, so a file that is not JSON at all fails
 * here with a clear message rather than as a 400 from the server.
 */
function importSessionButton() {
  const input = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await Api.importSession(parsed);
      await renderSessionList();
      await openSession(res.sessionId);
    } catch (err) {
      alert(`Could not import that file: ${err.message}`);
    } finally {
      input.value = ''; // so re-picking the same file fires onchange again
    }
  };
  const btn = el('button', { class: 'nav-btn', title: 'Load a session exported as JSON', onclick: () => input.click() }, 'Import session');
  return el('span', {}, btn, input);
}

/* ---------- global state ---------- */
const App = {
  config: { endpoints: [] },
  personas: [],
  presets: { consolidatorTemplate: '', councils: [], roundtables: [] },
  documents: [],
  modelsByEndpoint: {}, // endpointId -> string[] (lazy, cached)
  tagFilter: null,      // one tag at a time, or null for everything
  selecting: false,     // sidebar is in pick-several-to-delete mode
  selected: new Set(),  // session ids ticked while selecting
  hideThinking: localStorage.getItem('rsconclave.hideThinking') === '1',
  streamBuf: new Map(), // entryId -> full streamed text; the pill reads this when hiding
  // entryId -> { chars, deltas, start } for every answer being written, seeded
  // from the server's count on every state event and grown by each token. See
  // TurnState. `start` is performance.now() at its first token.
  live: new Map(),
  modelInfoByEndpoint: {}, // endpointId -> { model: {contextLength, numCtx} }
  session: null, // session currently shown (active run or a loaded historical one)
  runState: { sessionId: null, phase: 'idle' },
  currentView: null,

  isActiveSession() {
    return this.session && this.runState.sessionId === this.session.id;
  },

  /*
   * Stale while revalidating.
   *
   * The list is cached for the life of the page because pickers ask for it
   * constantly, but a model pulled on the box after the page loaded then
   * stayed invisible until a reload - or until Settings was saved, which
   * clears these caches as a side effect. That made "write your config to
   * disk" the documented way to see a new model, which nobody would guess
   * and which this app never said out loud.
   *
   * So the cached answer comes back immediately, and a refetch runs behind
   * it. Only a list that actually CHANGED raises an event, so the common
   * case costs one background request and re-renders nothing.
   */
  async loadModels(endpointId, force = false) {
    const cached = this.modelsByEndpoint[endpointId];
    if (!force && cached) {
      this.revalidateModels(endpointId);
      return cached;
    }
    const { models } = await Api.getModels(endpointId);
    this.modelsByEndpoint[endpointId] = models;
    // context info loads in the background; pickers re-label when it lands
    this.loadModelInfo(endpointId).catch(() => {});
    return models;
  },

  /** Refetch behind a cached list; announce only a real change. */
  revalidateModels(endpointId) {
    if (this._revalidating?.has(endpointId)) return; // one in flight is enough
    (this._revalidating ??= new Set()).add(endpointId);
    Api.getModels(endpointId)
      .then(({ models }) => {
        const before = this.modelsByEndpoint[endpointId] ?? [];
        if (before.length === models.length && before.every((m, i) => m === models[i])) return;
        this.modelsByEndpoint[endpointId] = models;
        // The info map is keyed by model, so a new model has no entry yet.
        delete this.modelInfoByEndpoint[endpointId];
        this.loadModelInfo(endpointId).catch(() => {});
        document.dispatchEvent(new CustomEvent('models-changed', { detail: { endpointId, models } }));
      })
      // A box that is off must not turn a working picker into an error.
      .catch(() => {})
      .finally(() => this._revalidating.delete(endpointId));
  },

  async loadModelInfo(endpointId) {
    if (this.modelInfoByEndpoint[endpointId]) return this.modelInfoByEndpoint[endpointId];
    const { info } = await Api.getModelInfo(endpointId);
    this.modelInfoByEndpoint[endpointId] = info;
    document.dispatchEvent(new CustomEvent('model-info-loaded', { detail: { endpointId } }));
    return info;
  },

  modelInfo(endpointId, model) {
    return this.modelInfoByEndpoint[endpointId]?.[model] ?? null;
  },

  /** `before` is the entry a new one goes ahead of; without it, the end. */
  upsertEntry(entry, before) {
    if (!this.session) return;
    const { entries } = this.session;
    const i = entries.findIndex((e) => e.id === entry.id);
    if (i >= 0) { entries[i] = entry; return; }
    const at = before ? entries.findIndex((e) => e.id === before) : -1;
    entries.splice(at < 0 ? entries.length : at, 0, entry);
  },

  appendToken(entryId, delta) {
    let full = null;
    if (this.session) {
      const e = this.session.entries.find((x) => x.id === entryId);
      if (e) { e.text += delta; full = e.text; }
    }
    const node = document.querySelector(`[data-entry-body="${entryId}"]`);
    if (node) {
      /*
       * The full stream is tracked separately from the DOM because the DOM may
       * be FILTERED: with "hide reasoning" on, the node shows only prose, so
       * neither the pill nor a later toggle-off could recover the reasoning
       * from node.textContent. The entry (when the session is loaded) is the
       * authority; the buffer covers the gap when it is not.
       */
      if (full === null) full = (this.streamBuf.get(entryId) ?? node.textContent) + delta;
      this.streamBuf.set(entryId, full);
      const scroller = node.closest('.transcript-scroll, .view-scroll');
      const nearBottom = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
      if (this.hideThinking) node.textContent = visibleDuringStream(full);
      else node.textContent += delta;
      if (scroller && nearBottom) scroller.scrollTop = scroller.scrollHeight;
      // Cards only re-render on entry/state events, never per token - so the
      // reasoning/streaming pill would otherwise stay whatever it was when
      // the card was stamped, before any tokens existed. It reads the FULL
      // text: with reasoning hidden, the visible text is exactly the part
      // with no <think> in it, and the pill would never say "reasoning" again.
      const pill = node.closest('.card, .bubble')?.querySelector('.badge.busy');
      if (pill) pill.textContent = livePillText(entryId, full);
    }
  },
};

/* ---------- view switching ---------- */
const views = {};
function showView(name) {
  App.currentView = name;
  for (const [n, section] of Object.entries(views)) section.classList.toggle('hidden', n !== name);
  // selected state uses --se-active; the accent stays reserved for primary actions
  for (const n of ['chat', 'council', 'roundtable', 'pipeline', 'settings']) {
    document.getElementById(`nav-${n}`).classList.toggle('selected', name === n && !App.session);
  }
}

function viewForSession(session) {
  return session.mode; // council | roundtable | pipeline - view names match modes
}

function mountSessionView(session) {
  const name = viewForSession(session);
  if (name === 'council') Council.mount(session);
  else if (name === 'pipeline') Pipeline.mount(session);
  else if (name === 'chat') Chat.mount(session);
  else Roundtable.mount(session);
  showView(name);
}

/*
 * Sequence-guarded, the same way the search box is. Click session A then B
 * quickly and whichever response lands LAST won - so a slow fetch for A could
 * mount A's transcript while the sidebar highlighted B, and the two disagreed
 * until the next click.
 */
let openSeq = 0;
async function openSession(id) {
  const mySeq = ++openSeq;
  const session = await Api.getSession(id);
  if (mySeq !== openSeq) return; // a newer click already won
  App.session = session;
  mountSessionView(App.session);
  renderSessionList();
  renderTitle(); // the tab carries the session name, and no state event fires here
}

/* ---------- session search ---------- */

/** Text node with each case-insensitive occurrence of q wrapped for emphasis.
 *  Built with elements, never markup - snippets contain model output. */
function highlightMatches(text, q) {
  const wrap = el('span', {});
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  let pos = 0;
  for (let idx = lower.indexOf(needle); idx !== -1; idx = lower.indexOf(needle, pos)) {
    wrap.append(text.slice(pos, idx), el('span', { class: 'search-mark' }, text.slice(idx, idx + q.length)));
    pos = idx + q.length;
  }
  wrap.append(text.slice(pos));
  return wrap;
}

function renderSearchResults(results, q) {
  const ul = document.getElementById('session-list');
  if (!results.length) {
    ul.replaceChildren(el('li', { class: 'muted' }, 'no matches'));
    return;
  }
  ul.replaceChildren(...results.map((r) =>
    el('li', { onclick: () => openSession(r.id) },
      el('span', {}, r.title),
      el('span', { class: 'sess-meta' },
        el('span', {}, `${r.mode} · ${r.total} match${r.total === 1 ? '' : 'es'}`)),
      ...r.hits.map((h) =>
        el('div', { class: 'search-hit' },
          el('span', { class: 'search-speaker' }, h.speaker + ': '),
          highlightMatches(h.snippet, q))),
    )));
}

function initSearch() {
  const input = document.getElementById('session-search');
  let timer = null;
  let seq = 0; // out-of-order guard: a slow early response must not clobber a newer one
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = input.value.trim();
      const mySeq = ++seq;
      if (q.length < 2) {
        renderSessionList();
        return;
      }
      try {
        const { results } = await Api.searchSessions(q);
        if (mySeq === seq) renderSearchResults(results, q);
      } catch {}
    }, 250);
  });
}

/* ---------- session list ---------- */
/**
 * Chips for every tag in use, plus "all". Rendered from the sessions themselves
 * rather than a stored tag list, so deleting the last session with a tag makes
 * that tag disappear on its own.
 */
function renderTagFilter(sessions) {
  const host = document.getElementById('tag-filter');
  if (!host) return;
  const tags = [...new Set(sessions.flatMap((s) => s.tags ?? []))].sort((a, b) => a.localeCompare(b));
  if (!tags.length) {
    host.replaceChildren();
    App.tagFilter = null;
    return;
  }
  // A filter pinned to a tag that no longer exists would hide everything.
  if (App.tagFilter && !tags.includes(App.tagFilter)) App.tagFilter = null;

  const chip = (label, value) =>
    el('button', {
      class: 'mini tag-chip' + (App.tagFilter === value ? ' selected' : ''),
      onclick: () => {
        App.tagFilter = App.tagFilter === value ? null : value;
        renderSessionList();
      },
    }, label);
  host.replaceChildren(chip('all', null), ...tags.map((t) => chip(t, t)));
}

/*
 * Bulk delete. Testing this app produces dozens of throwaway sessions in an
 * afternoon, and clearing them one confirm at a time is its own chore.
 *
 * "All" means everything CURRENTLY LISTED, not everything on disk - with a tag
 * filter active that is the whole point, and a select-all that silently
 * reached past the filter would be the kind of surprise you cannot undo.
 */
function renderBulkBar(sessions) {
  const host = document.getElementById('session-bulk');
  if (!host) return;
  const visible = sessions.map((s) => s.id);
  if (!App.selecting) {
    host.replaceChildren(el('button', {
      class: 'mini',
      title: 'Pick several sessions to delete at once',
      onclick: () => { App.selecting = true; App.selected = new Set(); renderSessionList(); },
    }, 'Select'));
    return;
  }
  const chosen = visible.filter((id) => App.selected.has(id));
  host.replaceChildren(
    el('span', { class: 'muted' }, `${chosen.length} of ${visible.length}`),
    el('span', { class: 'grow' }),
    el('button', { class: 'mini', onclick: () => { for (const id of visible) App.selected.add(id); renderSessionList(); } }, 'all'),
    el('button', { class: 'mini', onclick: () => { App.selected = new Set(); renderSessionList(); } }, 'none'),
    el('button', {
      class: 'mini danger',
      disabled: chosen.length ? null : 'disabled',
      onclick: async () => {
        if (!confirm(`Delete ${chosen.length} session${chosen.length === 1 ? '' : 's'}? This cannot be undone.`)) return;
        try {
          const { skipped } = await Api.deleteSessions(chosen);
          // The live run is skipped rather than failing the batch, so say so
          // instead of leaving one row behind with no explanation.
          if (skipped) alert(`${skipped} session was left alone because it is the active run. Stop it first.`);
        } catch (err) { alert(err.message); }
        if (App.session && chosen.includes(App.session.id)) App.session = null;
        App.selecting = false;
        App.selected = new Set();
        renderSessionList();
      },
    }, 'Delete'),
    el('button', { class: 'mini', onclick: () => { App.selecting = false; App.selected = new Set(); renderSessionList(); } }, 'Cancel'),
  );
}

async function renderSessionList() {
  // While a search is active, its results own the list - the background
  // refreshes that fire on session events must not clobber them.
  const searchBox = document.getElementById('session-search');
  if (searchBox && searchBox.value.trim().length >= 2) return;
  let sessions = [];
  try {
    sessions = await Api.listSessions();
  } catch {}

  renderTagFilter(sessions);
  // Filtering, not grouping: a session can carry several tags, so grouping would
  // have to either duplicate rows or pick a winner. One active tag at a time
  // keeps the list honest about what it is showing.
  if (App.tagFilter) sessions = sessions.filter((s) => (s.tags ?? []).includes(App.tagFilter));

  renderBulkBar(sessions);

  const ul = document.getElementById('session-list');
  ul.replaceChildren(
    ...sessions.map((s) =>
      el(
        'li',
        {
          class: [App.session?.id === s.id ? 'active' : '', App.selecting ? 'selectable' : ''].filter(Boolean).join(' '),
          // In select mode a click picks rather than opens. Loading a session
          // mid-selection would swap the whole view out from under the choice
          // being made.
          onclick: () => {
            if (!App.selecting) return openSession(s.id);
            if (App.selected.has(s.id)) App.selected.delete(s.id);
            else App.selected.add(s.id);
            renderSessionList();
          },
        },
        App.selecting
          ? el('input', {
              type: 'checkbox',
              // Rendered from the set rather than left to the DOM, so the state
              // survives the re-render this list does on every session event.
              ...(App.selected.has(s.id) ? { checked: 'checked' } : {}),
              onclick: (ev) => ev.stopPropagation(),
              onchange: () => {
                if (App.selected.has(s.id)) App.selected.delete(s.id);
                else App.selected.add(s.id);
                renderBulkBar(sessions);
              },
            })
          : null,
        // A conversation wearing a persona that remembers is not an ordinary
        // chat: what is said in it can outlive it, so it is worth knowing
        // before opening - and worth thinking twice about deleting.
        el('span', { class: rememberingPersona(s) ? 'sess-memory' : null },
          rememberingPersona(s) ? '◈ ' : '', s.title),
        el(
          'span',
          { class: 'sess-meta' },
          el('span', {}, rememberingPersona(s)
            ? `${s.mode} · memory: ${rememberingPersona(s).name} · ${s.status}`
            : `${s.mode} · ${s.status}`),
          ...(s.tags?.length ? [el('span', { class: 'sess-tags' }, s.tags.join(' · '))] : []),
          el('span', {
            class: 'sess-del',
            title: 'delete session',
            onclick: async (ev) => {
              ev.stopPropagation();
              if (!confirm(`Delete "${s.title}"?`)) return;
              try {
                await Api.deleteSession(s.id);
              } catch (err) {
                alert(err.message);
              }
              if (App.session?.id === s.id) App.session = null;
              renderSessionList();
            },
          }, '✕'),
        ),
      ),
    ),
  );
}

/* ---------- status strip ---------- */
/*
 * The tab title, which is the only part of this app visible from another tab.
 *
 * A local run can take a minute or more, so tabbing away is the normal thing
 * to do - and until now the tab said "RSOperator" whether it was thinking hard
 * or had finished ten minutes ago.
 *
 * The state marker goes FIRST because a background tab is narrow enough to
 * show only a few characters; a leading dot reads as "still going" at a glance
 * without anything else being legible. The app name stays on the end, for the
 * usual case of several tabs open at once.
 *
 * Deliberately no Notification API: it needs a permission prompt, and a local
 * tool asking for one is exactly the sort of thing that makes people wonder
 * what else it is doing. The title costs nothing and asks for nothing.
 */
const TITLE_APP = document.title;
let titleLastPhase = 'idle';
let titleWaitingUnseen = false;

/*
 * NOTHING FROM THE CONVERSATION GOES IN THE TAB TITLE.
 *
 * The first version put the session title and the speaking model up there,
 * which read well in a wide tab and was wrong anyway: a tab title is one of
 * the leakiest surfaces a browser has. It shows up in screenshots, screen
 * shares, the alt-tab switcher, and browser history - places the prompt has no
 * business being just because you looked away for a minute. It was also too
 * long to survive the truncation a background tab applies.
 *
 * So: a marker and the app name, nothing else. The marker leads because tabs
 * truncate from the right, which is also why every mail and chat client puts
 * its unread count in front rather than behind.
 */
function renderTitle() {
  const st = App.runState;
  const running = st.phase === 'generating' || st.phase === 'auto_stepping';
  const wasRunning = titleLastPhase === 'generating' || titleLastPhase === 'auto_stepping';
  // Finishing while you were watching is not news; you saw it happen.
  if (wasRunning && !running && document.hidden) titleWaitingUnseen = true;
  if (running) titleWaitingUnseen = false;
  titleLastPhase = st.phase;

  /*
   * A gated roundtable waits on you indefinitely, so it counts as something
   * waiting whether or not you were here when it stopped. Chat rests in the
   * same phase between every message - marking that would pin the badge on
   * permanently, which is the same as no badge at all.
   */
  const gateWaiting = st.phase === 'awaiting_gate' && st.mode === 'roundtable';
  if (gateWaiting || titleWaitingUnseen) document.title = `(1) ${TITLE_APP}`;
  else if (running) document.title = `● ${TITLE_APP}`;
  else document.title = TITLE_APP;
}

// Coming back to the tab IS the acknowledgement; nothing else clears it.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    titleWaitingUnseen = false;
    renderTitle();
  }
});

/** "loading X on workshop-box…" - named only when there is more than one box to mean. */
function loadingText(turn) {
  const host = App.config.endpoints.length > 1 ? turn?.host : '';
  return `loading ${turn?.speaker ?? 'model'} on ${host || 'remote box'}…`;
}

function respondingText(turn) {
  const host = App.config.endpoints.length > 1 ? turn?.host : '';
  return `${turn?.speaker ?? '…'} is responding${host ? ` on ${host}` : ''}`;
}

/** The answer being written, for the modes that only ever write one at a time. */
const onlyTurn = () => App.runState.turns?.[0];

/*
 * One block of the status strip: what is happening, how full the window is,
 * and how fast the reply is coming. Kept and refilled rather than rebuilt,
 * because this runs on every frame while tokens arrive, and a hover's tooltip
 * closes when the thing under the pointer is replaced.
 */
const statusBlocks = [];
function statusBlock(i) {
  if (statusBlocks[i]) return statusBlocks[i];
  const b = {
    phase: el('div', { class: 'status-phase' }),
    fill: el('div', { class: 'context-meter-fill' }),
    label: el('span', { class: 'context-meter-label' }),
    reply: el('div', {
      class: 'reply-meter',
      title: 'Estimated while the reply streams, counting from its first token, so loading the model is left out. '
        + "The server's exact count replaces it when the turn ends.",
    }),
  };
  b.meter = el('div', {}, el('div', { class: 'context-meter' }, b.fill), b.label);
  b.root = el('div', { class: 'status-turn' }, b.phase, b.meter, b.reply);
  document.getElementById('status-turns').append(b.root);
  return statusBlocks[i] = b;
}

function renderStatus() {
  renderTitle();
  const strip = document.getElementById('status-strip');
  const st = App.runState;
  const busy = st.phase !== 'idle' && st.phase !== 'done';
  // Someone else's generation occupies the box; say so without saying whose.
  const elsewhere = !busy && (App.boxBusy || st.boxBusy);
  strip.classList.toggle('hidden', !busy && !elsewhere);
  if (!busy && !elsewhere) return;

  // One block per box at work, and one to say what is happening when none is.
  const turns = busy && st.phase === 'generating' ? st.turns ?? [] : [];
  if (turns.length) {
    turns.forEach((t, i) => fillStatusBlock(statusBlock(i), t.waitingFirstToken ? loadingText(t) : respondingText(t), t, t.entryId));
  } else if (elsewhere) {
    fillStatusBlock(statusBlock(0), 'box busy - another user is generating', {});
  } else {
    fillStatusBlock(statusBlock(0), st.phase === 'awaiting_gate' ? `waiting - next: ${st.nextSpeaker ?? '?'}` : st.phase, st);
  }
  statusBlocks.forEach((b, i) => b.root.classList.toggle('hidden', i >= Math.max(1, turns.length)));
}

/** `st` holds the context figures; `entryId` the answer being written, if there is one. */
function fillStatusBlock(block, text, st, entryId) {
  block.phase.textContent = text;
  // Its own line, not part of the meter's label: a server whose window is
  // unknown has no meter, and its speed is still worth watching.
  const reply = liveLine(entryId);
  // Empty rather than hidden until the first token, or "hide reasoning" would
  // move down a line at the moment someone is reaching for it.
  block.reply.textContent = reply ? `reply ${reply}` : '\u00a0';
  block.reply.classList.toggle('hidden', !entryId);
  block.meter.classList.toggle('hidden', st.contextPct === undefined);
  if (st.contextPct !== undefined) {
    /*
     * The prompt PLUS the reply so far, while it streams. The window holds
     * both, and a model reasoning at length fills it as it goes - the
     * prompt-only figure sat at 40% while a reply pushed the real total past
     * the window, which is the moment worth stopping it.
     */
    const gen = liveTokens(entryId);
    const used = (st.contextTokens ?? 0) + gen;
    const pct = gen && st.contextWindow ? Math.round((used / st.contextWindow) * 100) : st.contextPct;
    const { fill, label } = block;
    fill.style.width = `${Math.min(100, pct)}%`;
    fill.classList.toggle('warn', pct >= 90 && pct <= 100);
    fill.classList.toggle('crit', pct > 100);
    const base = `~${fmtK(used)} of ${fmtK(st.contextWindow)} ctx (${pct}%)`;
    if (pct > 100) {
      // Only Ollama quietly drops the oldest turns and answers anyway. Another
      // server's behaviour past its window is its own business, and claiming
      // otherwise sent people to look at the wrong machine.
      label.textContent = st.contextLocal
        ? `${base} - OVERFLOWING: Ollama is silently truncating from the top!`
        : `${base} - OVER THE LIMIT for this server's context window`;
      label.classList.add('ctx-overflow');
    } else if (pct >= 90) {
      label.textContent = `${base} - nearly full`;
      label.classList.add('ctx-overflow');
    } else {
      label.textContent = base;
      label.classList.remove('ctx-overflow');
    }
  }
}

/*
 * Tokens arrive dozens a second; the meter needs to keep up with them, not
 * repaint for each one. One render per frame, and none while the tab is hidden.
 */
let statusQueued = false;
function scheduleStatus() {
  if (statusQueued) return;
  statusQueued = true;
  requestAnimationFrame(() => {
    statusQueued = false;
    renderStatus();
  });
}

/** Take the server's count for every answer being written; see TurnState. */
function syncLive(state) {
  App.live = new Map((state.turns ?? []).map((t) => [t.entryId, {
    chars: t.chars ?? 0,
    deltas: t.deltas ?? 0,
    start: t.ms === undefined ? null : performance.now() - t.ms,
  }]));
}

/* ---------- SSE ---------- */
function connectSse() {
  const es = new EventSource('/events');

  /*
   * A snapshot arrives on every connect - including the silent reconnects
   * EventSource does after a network blip, a laptop waking, or a server
   * restart. It used to remount the active run's view unconditionally, so a
   * user reading a different session, editing Settings, or halfway through a
   * setup form was yanked to the live run and lost what they had typed, for no
   * reason they could see.
   *
   * Attaching on the FIRST snapshot is the behaviour worth keeping: open the app
   * with a run in progress and it takes you there. After that, a snapshot only
   * refreshes what you are already looking at.
   */
  let firstSnapshot = true;
  es.addEventListener('snapshot', (ev) => {
    const { state, session } = JSON.parse(ev.data);
    App.runState = state;
    syncLive(state);
    if (session) {
      if (App.session?.id === session.id) {
        // Already attached: take the fresh data (the run may have advanced
        // while we were disconnected) without remounting, so drafts and scroll
        // position survive.
        App.session = session;
        currentViewRenderContent();
      } else if (firstSnapshot && !App.session) {
        App.session = session;
        mountSessionView(session);
      }
    }
    firstSnapshot = false;
    renderStatus();
    renderSessionList();
    currentViewUpdate();
  });

  es.addEventListener('state', (ev) => {
    App.runState = JSON.parse(ev.data);
    syncLive(App.runState);
    renderStatus();
    currentViewUpdate();
    if (App.runState.phase !== 'generating') renderBoxStatus();
    if (App.runState.phase === 'done') renderSessionList();
  });

  es.addEventListener('entry', (ev) => {
    const { before, ...entry } = JSON.parse(ev.data);
    App.streamBuf.delete(entry.id); // the entry now carries its own full text
    if (App.session && App.runState.sessionId === App.session.id) {
      App.upsertEntry(entry, before);
      currentViewRenderContent();
    }
    renderSessionList();
  });

  es.addEventListener('token', (ev) => {
    const { entryId, delta } = JSON.parse(ev.data);
    // Server events arrive in order, so the count a state event carried
    // already includes every token sent before it; these are the ones after.
    let live = App.live.get(entryId);
    if (!live) App.live.set(entryId, live = { chars: 0, deltas: 0, start: null });
    live.chars += delta.length;
    live.deltas++;
    live.start ??= performance.now();
    App.appendToken(entryId, delta);
    scheduleStatus();
  });

  es.addEventListener('busy', (ev) => {
    const { busy } = JSON.parse(ev.data);
    // Only meaningful when the run is not ours; our own state renders richer.
    App.boxBusy = busy && App.runState.sessionId === null;
    renderStatus();
  });

  es.addEventListener('session-title', (ev) => {
    const { sessionId, title } = JSON.parse(ev.data);
    if (App.session?.id === sessionId) {
      App.session.title = title;
      const h = document.querySelector('.view:not(.hidden) h3.view-title');
      if (h) h.textContent = title;
    }
    renderSessionList();
  });

  es.addEventListener('remove-entry', (ev) => {
    const { entryId, sessionId } = JSON.parse(ev.data);
    // Scoped by session. Filtering on the id alone meant a reroll driven from
    // one tab could strip entries out of a DIFFERENT session open in another -
    // forks used to share entry ids with their source, which made that
    // reachable. Fork mints fresh ids now; this is the belt to that braces.
    if (App.session && (!sessionId || App.session.id === sessionId)) {
      App.session.entries = App.session.entries.filter((e) => e.id !== entryId);
      currentViewRenderContent();
    }
  });

  /*
   * The server's error channel. It is named 'error-event' rather than 'error'
   * because EventSource already defines an 'error' event for transport
   * failures - a server-sent event of that name is ambiguous with it. This
   * listener existed as an empty stub against a name the server never emitted,
   * so every recoverable failure the engine reported was dropped on the floor;
   * errors only appeared where a view happened to render state.lastError, and
   * council did not.
   */
  es.addEventListener('error-event', (ev) => {
    let message = 'the run failed';
    try { message = JSON.parse(ev.data).message || message; } catch {}
    App.runState.lastError = message;
    currentViewUpdate();
    currentViewRenderContent();
    renderStatus();
  });
  es.onerror = () => {
    /* EventSource auto-reconnects; snapshot will resync us */
  };
}

function currentViewUpdate() {
  if (App.currentView === 'council') Council.updateState();
  else if (App.currentView === 'roundtable') Roundtable.updateState();
  else if (App.currentView === 'pipeline') Pipeline.updateState();
  else if (App.currentView === 'chat') Chat.updateState();
}
function currentViewRenderContent() {
  if (App.currentView === 'council') Council.renderCards();
  else if (App.currentView === 'roundtable') Roundtable.renderTranscript();
  else if (App.currentView === 'pipeline') Pipeline.renderCards();
  else if (App.currentView === 'chat') Chat.renderTranscript();
}

/* ---------- what's loaded on the box ---------- */
async function renderBoxStatus() {
  const div = document.getElementById('box-status');
  let data;
  try {
    data = await Api.getPs();
  } catch {
    return;
  }
  const blocks = [];
  for (const ep of data.endpoints) {
    // state gets a shape as well as a colour
    const dotClass = ep.error ? 'dot bad' : ep.models.length ? 'dot ok' : 'dot';
    const head = el('div', {}, el('span', { class: dotClass }), el('span', { class: 'box-name' }, ep.name));
    const rows = ep.error
      ? [el('div', { class: 'box-model' }, 'unreachable')]
      : ep.models.length
        ? ep.models.map((m) => el('div', { class: 'box-model' }, `${m.name} · ${m.vramGb} GB`))
        : [el('div', { class: 'box-model' }, 'nothing loaded')];
    blocks.push(el('div', { class: 'box-ep' }, head, ...rows));
  }
  div.replaceChildren(...blocks);
}

/* ---------- mobile drawer ---------- */
function closeDrawer() {
  document.body.classList.remove('drawer-open');
}

function initDrawer() {
  document.getElementById('nav-drawer').onclick = () =>
    document.body.classList.toggle('drawer-open');
  document.getElementById('drawer-backdrop').onclick = closeDrawer;
  // Choosing anything in the sidebar is a destination: close the drawer so
  // the view you asked for is what you see. No-op on desktop, where the
  // class has no effect.
  document.getElementById('sidebar').addEventListener('click', (e) => {
    if (e.target.closest('button, li')) closeDrawer();
  });
}

/* ---------- resizable sidebar ---------- */
const SIDEBAR_KEY = 'rsconclave.sidebarWidth';
const SIDEBAR_MIN = 180;
const SIDEBAR_DEFAULT = 235;
/** Upper bound is a share of the window, not a constant: 480px is half of a
 *  small laptop screen but a sliver of a 4K one. */
const sidebarMax = () => Math.max(SIDEBAR_MIN, Math.min(560, window.innerWidth - 320));

function setSidebarWidth(px, persist) {
  const w = Math.round(Math.max(SIDEBAR_MIN, Math.min(sidebarMax(), px)));
  document.documentElement.style.setProperty('--se-sidebar-w', w + 'px');
  if (persist) {
    try { localStorage.setItem(SIDEBAR_KEY, String(w)); } catch {}
  }
  return w;
}

function initSidebarResize() {
  const handle = document.getElementById('sidebar-resize');
  const sidebar = document.getElementById('sidebar');
  if (!handle || !sidebar) return;

  const saved = Number(localStorage.getItem(SIDEBAR_KEY) || 0);
  if (saved) setSidebarWidth(saved, false);

  /*
   * Pointer events rather than mouse events: one code path covers mouse, pen and
   * touch. The move/up listeners go on window, NOT on the handle - a drag that
   * outruns a 7px target would otherwise deliver its events to whatever the
   * cursor passed over instead. setPointerCapture would also solve that, but it
   * throws when the pointer is not live and would then take the listener
   * registration down with it, leaving a handle that does nothing.
   *
   * Width is measured from the sidebar's own left edge, so it does not matter
   * where inside the handle the grab started.
   */
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const left = sidebar.getBoundingClientRect().left;
    document.body.classList.add('resizing-sidebar');

    const move = (ev) => setSidebarWidth(ev.clientX - left, false);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.classList.remove('resizing-sidebar');
      // Persist once, on release, rather than on every pointermove.
      setSidebarWidth(sidebar.getBoundingClientRect().width, true);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });

  handle.addEventListener('dblclick', () => setSidebarWidth(SIDEBAR_DEFAULT, true));

  // Keyboard: the handle is focusable, so it has to be operable without a mouse.
  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 32 : 8;
    const current = sidebar.getBoundingClientRect().width;
    if (e.key === 'ArrowLeft') setSidebarWidth(current - step, true);
    else if (e.key === 'ArrowRight') setSidebarWidth(current + step, true);
    else if (e.key === 'Home') setSidebarWidth(SIDEBAR_DEFAULT, true);
    else return;
    e.preventDefault();
  });

  /*
   * Re-apply the stored width on every resize, letting the clamp decide. The
   * stored value is absolute, so a narrow window has to squeeze it - but only
   * for as long as the window is narrow. Clamping in place instead (and leaving
   * it there) meant one trip through a phone-sized window permanently shrank
   * the sidebar until a reload. Not persisted, so the preference survives.
   */
  window.addEventListener('resize', () => {
    const stored = Number(localStorage.getItem(SIDEBAR_KEY) || 0) || SIDEBAR_DEFAULT;
    setSidebarWidth(stored, false);
  });
}

/* ---------- init ---------- */
async function init() {
  initThemePicker();
  initWideToggle();
  initDrawer();
  initSidebarResize();
  /*
   * The hide-reasoning toggle lives in the status strip because that is the
   * only thing on screen at the exact moment the reasoning is streaming past.
   * Flipping it mid-stream re-renders every live bubble at once - waiting for
   * the next token would usually be imperceptible, but the one time it is not
   * is a model sitting silent inside a long think, which is exactly when
   * someone reaches for this.
   */
  const hideBox = document.getElementById('hide-think-box');
  hideBox.checked = App.hideThinking;
  hideBox.addEventListener('change', () => {
    App.hideThinking = hideBox.checked;
    try { localStorage.setItem('rsconclave.hideThinking', App.hideThinking ? '1' : '0'); } catch {}
    for (const entry of App.session?.entries.filter((e) => App.live.has(e.id)) ?? []) {
      const node = document.querySelector(`[data-entry-body="${entry.id}"]`);
      if (node) node.textContent = liveText(entry.text);
    }
  });
  document.getElementById('import-slot')?.replaceChildren(importSessionButton());
  initSearch();

  // Auth first: without a session every data call below would 401 anyway.
  // Auth.check shows the login/setup overlay and returns null when signed out;
  // signing in reloads the page, which lands back here with a cookie.
  try {
    App.user = await Auth.check();
  } catch (err) {
    document.body.append(el('div', { class: 'error-text', style: 'padding: 20px' },
      'Cannot reach the server: ' + err.message));
    return;
  }
  if (!App.user) return;
  const chip = document.getElementById('user-chip');
  chip.classList.remove('hidden');
  chip.querySelector('.user-name').textContent = App.user;

  views.chat = document.getElementById('view-chat');
  views.council = document.getElementById('view-council');
  views.roundtable = document.getElementById('view-roundtable');
  views.pipeline = document.getElementById('view-pipeline');
  views.settings = document.getElementById('view-settings');

  document.getElementById('nav-chat').onclick = () => {
    App.session = null;
    Chat.mount(null);
    showView('chat');
    renderSessionList();
  };
  document.getElementById('nav-council').onclick = () => {
    App.session = null;
    Council.mount(null);
    showView('council');
    renderSessionList();
  };
  document.getElementById('nav-roundtable').onclick = () => {
    App.session = null;
    Roundtable.mount(null);
    showView('roundtable');
    renderSessionList();
  };
  document.getElementById('nav-pipeline').onclick = () => {
    App.session = null;
    Pipeline.mount(null);
    showView('pipeline');
    renderSessionList();
  };
  document.getElementById('nav-settings').onclick = () => {
    Settings.mount();
    showView('settings');
  };

  try {
    [App.config, App.personas, App.presets, App.documents] = await Promise.all([
      Api.getConfig(),
      Api.getPersonas(),
      Api.getPresets(),
      Api.getDocuments(),
    ]);
  } catch (err) {
    console.error('failed to load config', err);
  }

  connectSse();
  renderSessionList();
  renderBoxStatus();
  setInterval(renderBoxStatus, 30_000);

  // Enter steps the roundtable when the gate is open and focus isn't in a field
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
    // The print view lies over the session; Enter there must not step a
    // roundtable the reader cannot see.
    if (PrintView.root) return;
    if (App.currentView !== 'roundtable' || App.runState.phase !== 'awaiting_gate') return;
    // Scope to the roundtable view: chat mounts its own #gate-bar, and a
    // hidden chat view earlier in the DOM would otherwise shadow this one.
    const stepBtn = [...document.querySelectorAll('#view-roundtable #gate-bar button')].find((b) => b.textContent === 'Step ▸');
    if (stepBtn) stepBtn.click();
  });

  if (!App.config.endpoints.length) {
    Settings.mount();
    showView('settings');
  } else {
    Council.mount(null);
    showView('council');
  }
}

init();

/*
 * Export controls: the combined markdown every mode has, plus - for a council -
 * one file per answer in a zip. Every mode uses this bar. Only the council did
 * at first, so a chat with a reasoning model could only be exported with every
 * word of its reasoning, although the server had taken ?reasoning=0 for every
 * mode all along.
 *
 * The zip exists because a ten-member run over a large document produces an
 * export too big to hand to a model in one piece, and because a consolidator
 * smaller than the material flattens exactly the differences worth reading.
 * Separate files let each answer be read, or fed onward, on its own.
 */
function exportControls(session) {
  const withReasoning = el('input', { type: 'checkbox' });
  withReasoning.checked = true;
  const withPrompt = el('input', { type: 'checkbox' });
  withPrompt.checked = true;
  const q = () => {
    const off = [];
    if (!withReasoning.checked) off.push('reasoning=0');
    if (!withPrompt.checked) off.push('prompt=0');
    return off.length ? `?${off.join('&')}` : '';
  };
  const mdLink = el('a', { href: `/api/sessions/${session.id}/export.md`, download: '' },
    el('button', {}, 'Export markdown'));
  const zipLink = session.mode === 'council'
    ? el('a', { href: `/api/sessions/${session.id}/export.zip`, download: '' },
        el('button', { title: 'One markdown file per member answer, zipped' }, 'Export per answer'))
    : null;
  // The href is rebuilt on toggle rather than read at click time, because a
  // plain <a download> has no hook that runs before the browser follows it.
  const sync = () => {
    mdLink.href = `/api/sessions/${session.id}/export.md${q()}`;
    if (zipLink) zipLink.href = `/api/sessions/${session.id}/export.zip${q()}`;
  };
  withReasoning.addEventListener('change', sync);
  withPrompt.addEventListener('change', sync);
  sync();
  return el('span', { class: 'row' },
    mdLink, zipLink,
    printViewButton(session, () => ({ prompt: withPrompt.checked, reasoning: withReasoning.checked })),
    el('label', { class: 'row muted', style: 'gap: 4px',
      title: 'Reasoning is the model thinking aloud. Useful to read, wasteful to feed to another model.' },
      withReasoning, 'reasoning'),
    el('label', { class: 'row muted', style: 'gap: 4px',
      title: 'What was asked. Off when you only want the answers - the prompt is often the same few paragraphs at the top of every file.' },
      withPrompt, 'prompt'),
  );
}

/* ---------- print view ---------- */

/*
 * A session as one flowing document, to print or save as PDF.
 *
 * Printing the app itself gave one page: the transcript lives in a scroller
 * inside a full-height layout, and the printer only ever saw the screenful
 * that fitted the window. This lays the same entries out as a plain document
 * in the current theme, with the prompt, the reasoning or any single answer
 * left out on request. Ctrl+P on a session opens it for the length of the
 * print, so printing the ordinary way works too.
 *
 * The page-level choices live in the stylesheet (see "Print view" there):
 * @page { margin: 0 } keeps the browser's header and footer - title, this
 * page's address, date - off the paper, a spacer repeated on every page gives
 * the margin back in the page's own colour, and print-color-adjust keeps the
 * theme instead of swapping it for white paper.
 */
const PrintView = {
  root: null,
  session: null,
  opts: null,
  excluded: new Set(), // entry ids unticked in this print view
  transient: false,    // opened by Ctrl+P rather than the button: closes after printing

  open(session, opts = {}, transient = false) {
    this.close();
    this.session = session;
    this.opts = { prompt: opts.prompt !== false, reasoning: opts.reasoning !== false };
    this.excluded = new Set();
    this.transient = transient;
    this.root = el('div', { id: 'print-view' });
    document.body.append(this.root);
    document.documentElement.classList.add('printing');
    this.render();
    document.addEventListener('keydown', this.onKey);
  },

  close() {
    if (!this.root) return;
    this.root.remove();
    this.root = null;
    this.session = null;
    document.documentElement.classList.remove('printing');
    document.removeEventListener('keydown', this.onKey);
    renderTitle();
  },

  onKey(ev) {
    if (ev.key === 'Escape' && !PrintView.transient) PrintView.close();
  },

  render() {
    const s = this.session;
    const o = this.opts;
    const toggle = (key, label, title) => {
      const box = el('input', { type: 'checkbox', id: `print-opt-${key}` });
      box.checked = o[key];
      box.addEventListener('change', () => { o[key] = box.checked; this.render(); });
      return el('label', { class: 'row', style: 'gap: 4px', title }, box, label);
    };
    const controls = el('div', { class: 'print-controls' },
      el('button', { onclick: () => this.close(), title: 'Back to the session (Esc)' }, '← Back'),
      el('strong', {}, 'Print view'),
      toggle('prompt', 'prompt', 'What was asked'),
      toggle('reasoning', 'reasoning', 'The models thinking aloud, shown in full'),
      el('span', { class: 'muted' }, 'Untick an entry to leave it out.'),
      el('span', { class: 'grow' }),
      el('button', { class: 'primary', onclick: () => window.print(),
        title: 'Choose "Save to PDF" as the printer for a PDF. If an address prints at the top, set Margins to Default.' },
        'Print / Save as PDF'));

    const doc = el('td', { class: 'print-doc' },
      el('h1', { class: 'print-title' }, s.title),
      el('div', { class: 'print-meta' }, printMeta(s)));
    let asked = 0;
    for (const e of s.entries) {
      if (e.kind === 'user' && !o.prompt) continue;
      const label = printLabel(s, e, e.kind === 'user' ? asked++ : 0);
      doc.append(this.entrySection(e, label));
    }
    if (doc.childElementCount === 2) doc.append(el('p', { class: 'muted' }, 'Nothing to print with these settings.'));

    this.root.replaceChildren(
      controls,
      el('div', { class: 'print-bg' }),
      // The header and footer groups repeat on every printed page; their
      // spacers are the top and bottom margin, in the page's own colour.
      el('table', { class: 'print-frame' },
        el('thead', {}, el('tr', {}, el('td', {}, el('div', { class: 'print-spacer' })))),
        el('tfoot', {}, el('tr', {}, el('td', {}, el('div', { class: 'print-spacer' })))),
        el('tbody', {}, el('tr', {}, doc))));
  },

  entrySection(e, label) {
    const section = el('section', { class: `print-entry print-${e.kind}` });
    section.classList.toggle('excluded', this.excluded.has(e.id));
    const include = el('input', { type: 'checkbox', class: 'print-include', title: 'Include this entry', 'aria-label': `Include ${label}` });
    include.checked = !this.excluded.has(e.id);
    include.addEventListener('change', () => {
      if (include.checked) this.excluded.delete(e.id); else this.excluded.add(e.id);
      section.classList.toggle('excluded', !include.checked);
    });
    const marks = [];
    if (e.kind === 'error') marks.push(el('span', { class: 'sev crit' }, 'error'));
    const unfinished = unfinishedReason(e);
    if (unfinished) marks.push(el('span', { class: 'sev warn' }, unfinished.label));
    const stats = statsLine(e.stats, e.text);

    const body = el('div', { class: 'print-body' });
    const text = e.kind === 'user' || this.opts.reasoning ? e.text : stripThinkText(e.text);
    if (e.kind === 'error') {
      body.append(el('p', {}, e.error ?? 'error'));
    } else if (text.trim()) {
      renderEntryText(body, text, e.kind);
      // Folded reasoning would print as one word; on paper it is shown whole.
      for (const d of body.querySelectorAll('details.think')) {
        d.open = true;
        d.querySelector('summary').textContent = 'reasoning';
      }
    } else {
      body.append(el('p', { class: 'muted' }, this.opts.reasoning
        ? '(empty)'
        : '(nothing but reasoning - this turn stopped before writing an answer; tick reasoning to see it)'));
    }
    const pictures = entryImages(this.session.id, e);
    if (pictures) body.append(pictures);
    section.append(
      el('div', { class: 'print-entry-head' },
        include,
        el('span', { class: 'print-label' }, label),
        ...marks,
        el('span', { class: 'grow' }),
        stats ? el('span', { class: 'stats' }, stats) : null),
      body);
    return section;
  },
};

/** What an entry is called on paper; the same names the markdown export uses. */
function printLabel(session, e, askedIndex) {
  if (e.kind === 'user') {
    if (session.mode === 'council') return askedIndex === 0 ? 'Prompt' : 'Follow-up';
    if (session.mode === 'pipeline') return 'Input';
    return e.speaker || 'You';
  }
  if (e.kind === 'consolidation') {
    return `${session.mode === 'chat' ? 'Summary' : 'Consolidation'} - ${e.speaker}${e.namesHidden ? ' (not told the model names)' : ''}`;
  }
  return letterPrefix(session, e.memberIndex) + (e.model && e.speaker !== e.model ? `${e.speaker} (${e.model})` : e.speaker);
}

/** One line under the title: what kind of session, when, and who took part. */
function printMeta(session) {
  const c = session.config ?? {};
  const when = new Date(session.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const who = session.mode === 'council' ? `Members: ${(c.members ?? []).map((m) => m.model).join(', ')}`
    : session.mode === 'chat' ? `Model: ${c.model ?? '?'}`
      : session.mode === 'pipeline' ? `Stages: ${(c.stages ?? []).map((st) => st.name?.trim() || st.model).join(' → ')}`
        : `Participants: ${(c.participants ?? []).map((p) => p.name).join(', ')}`;
  const mode = { council: 'Council', chat: 'Chat', pipeline: 'Pipeline', roundtable: 'Roundtable' }[session.mode] ?? session.mode;
  return `${mode} · ${when} · ${who}`;
}

/**
 * The button that opens it. `getOpts` lets the council's export bar hand over
 * its own prompt and reasoning boxes, so what you set there is what you see.
 */
function printViewButton(session, getOpts = () => ({})) {
  return el('button', {
    title: 'The whole session as one document, to print or save as PDF',
    onclick: () => PrintView.open(App.session?.id === session.id ? App.session : session, getOpts()),
  }, 'Print view');
}

/*
 * Ctrl+P on a session prints the document rather than the one screenful the
 * app shows, by opening the print view for the length of the print. Either
 * way the session's title becomes the page title, which is what browsers
 * offer as the PDF's file name.
 */
addEventListener('beforeprint', () => {
  if (!PrintView.root && App.session) PrintView.open(App.session, {}, true);
  if (PrintView.session) document.title = PrintView.session.title;
});
addEventListener('afterprint', () => {
  if (PrintView.transient) PrintView.close();
  else renderTitle();
});

/*
 * The endpoints a setup form should offer: everything not switched off.
 *
 * A box that is powered down does not refuse a connection, it fails to answer,
 * so each one costs the full timeout. Measured on a six-host fleet with five
 * asleep: 12 seconds each. Skipping them is the difference between a form that
 * opens and a form you wait a minute for.
 */
function liveEndpoints() {
  return App.config.endpoints.filter((e) => !e.disabled);
}
