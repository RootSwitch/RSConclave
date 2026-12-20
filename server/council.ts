// Council mode: transcript assembly and consolidator prompt templating.
import type { ChatConfig, ChatMessage, CouncilConfig, CouncilMember, Document, Endpoint, Persona, Session, TranscriptEntry } from './types.ts';
import { InputError } from './errors.ts';
import { incompleteNote, isFinishedTurn, stripThink } from './text.ts';
import { withImageNote } from './images.ts';
import { ballotInstruction } from './vote.ts';
import { renderMemoryLayer } from './memory.ts';
import { renderDocumentsLayer } from './documents.ts';

/**
 * A member's standing instructions: its persona, and whatever that persona
 * remembers. Same layering and the same order as chat and roundtable, so one
 * persona behaves the same wherever it is seated.
 *
 * Empty for a member with no persona, which is every member unless you say
 * otherwise - a council's default is still the bare prompt.
 */
export function buildMemberSystemPrompt(member: CouncilMember, personas: Persona[], documents: Document[] = [], documentIds?: string[]): string {
  const persona = member.personaId ? personas.find((p) => p.id === member.personaId) : undefined;
  const layers: string[] = [];
  if (persona?.systemPrompt.trim()) layers.push(persona.systemPrompt.trim());
  const memory = persona ? renderMemoryLayer(persona) : '';
  if (memory) layers.push(memory);
  // Shared material is part of the QUESTION, not a difference between seats:
  // every member gets the same documents, so answers stay comparable.
  const docs = renderDocumentsLayer(documentIds, documents);
  if (docs) layers.push(docs);
  return layers.join('\n\n');
}

/**
 * Which computer an endpoint is on. Two ports on one machine share its card, so
 * they count as one box. Judged by the address as it was typed: a name and an
 * IP for the same machine look like two, which is what oneAtATime is for.
 */
export function boxOf(ep: Pick<Endpoint, 'baseUrl'>): string {
  let host: string;
  try {
    host = new URL(ep.baseUrl).hostname;
  } catch {
    return ep.baseUrl;
  }
  return host === '127.0.0.1' || host === '[::1]' ? 'localhost' : host;
}

/** Seat numbers sorted into one queue per box, each in seat order. */
export function seatsByBox(boxes: string[], oneAtATime?: boolean): number[][] {
  const queues = new Map<string, number[]>();
  boxes.forEach((box, seat) => {
    const key = oneAtATime ? '' : box;
    queues.set(key, [...(queues.get(key) ?? []), seat]);
  });
  return [...queues.values()];
}

/**
 * Where a member's answer goes in the round being run: ahead of every later
 * seat that has already started. Boxes start in whatever order they like, and a
 * transcript that reads in that order is a different one on every run.
 */
export function seatPosition(entries: TranscriptEntry[], memberIndex: number): number {
  const round = entries.findLastIndex((e) => e.kind === 'user') + 1;
  const later = entries.findIndex((e, i) => i >= round && (e.memberIndex ?? -1) > memberIndex);
  return later < 0 ? entries.length : later;
}

/** What a member's answer is called when the consolidator is not told its model. */
export function responseName(memberIndex: number): string {
  return `Response ${memberIndex < 26 ? String.fromCharCode(65 + memberIndex) : memberIndex + 1}`;
}

/**
 * The letter a member's answer went by in this session, for a reader who meets
 * "Response B" in the consolidation. Empty where names were never hidden.
 */
export function hiddenName(session: Session, e: TranscriptEntry): string {
  if (session.mode !== 'council' || e.kind === 'consolidation') return '';
  if (e.memberIndex === undefined || e.memberIndex < 0) return '';
  const hidden = (session.config as CouncilConfig).hideModelNames || session.entries.some((x) => x.namesHidden);
  return hidden ? responseName(e.memberIndex) : '';
}

/**
 * Render the {{RESPONSES}} block from completed member entries.
 * Errored/empty members are noted so the consolidator knows they're missing.
 */
export function renderResponses(config: CouncilConfig, entries: TranscriptEntry[]): string {
  const blocks: string[] = [];
  for (let i = 0; i < config.members.length; i++) {
    const m = config.members[i];
    const entry = entries.filter((e) => e.memberIndex === i).at(-1);
    const head = config.hideModelNames ? responseName(i).toUpperCase() : `RESPONSE FROM: ${m.model}`;
    /*
     * Judge emptiness on the ANSWER, not on the raw text.
     *
     * A reasoning model given a small output cap can spend the entire budget
     * inside <think>, close the tag, and stop with no prose at all. The raw
     * entry is then hundreds of characters long and passes any "did it say
     * something" test, while the part anyone can read is empty - so the
     * consolidator was handed a labelled block containing nothing and asked to
     * summarise it, which it duly did. Observed with a 120-token cap on a live
     * reasoning model; every other emptiness test in the codebase already
     * strips think first (see isFinishedTurn), and this one was missed.
     */
    const answer = entry ? stripThink(entry.text).trim() : '';
    /*
     * A skipped member is reported as skipped even when it had produced
     * something. Skip means "I do not want this one" - handing its half-answer
     * to the consolidator anyway would weigh an opinion the user rejected. The
     * text stays in the transcript to read or copy; it just does not vote.
     */
    if (entry?.error === 'skipped') {
      blocks.push(`=== ${head} ===
(skipped)
=== END RESPONSE ===`);
      continue;
    }
    // Ahead of the "used its whole budget reasoning" case below, which a
    // reasoning-only looping entry would otherwise match and misdescribe.
    if (entry?.error === 'looping') {
      blocks.push(`=== ${head} ===
(stopped - it had started repeating itself, so there is no answer from this member)
=== END RESPONSE ===`);
      continue;
    }
    if (entry && entry.kind !== 'error' && answer) {
      // Labelled format, so a cancelled partial is included and marked rather
      // than reported as "no response" for text the user can see on screen.
      blocks.push(`=== ${head}${incompleteNote(entry)} ===\n${answer}\n=== END RESPONSE ===`);
    } else {
      // Say which kind of nothing it was: "it thought and never answered" is a
      // cap to raise, "it errored" is something else entirely.
      const why = entry && entry.kind !== 'error' && entry.text.trim()
        ? '(no answer - the model used its whole output budget reasoning)'
        : '(no response - error)';
      blocks.push(`=== ${head} ===\n${why}\n=== END RESPONSE ===`);
    }
  }
  return blocks.join('\n\n');
}

export function renderTemplate(template: string, prompt: string, responses: string): string {
  // Function replacements: see renderStagePrompt. Model responses full of code
  // are the NORMAL case for a consolidator, so a "$&" in any member's answer
  // would otherwise corrupt the synthesis prompt silently.
  return template
    .replaceAll('{{PROMPT}}', () => prompt)
    .replaceAll('{{RESPONSES}}', () => responses);
}

export function buildConsolidatorPrompt(
  config: CouncilConfig,
  entries: TranscriptEntry[],
  template?: string,
  promptOverride?: string,
): string {
  return renderTemplate(
    template ?? config.consolidator.template,
    promptOverride ?? config.prompt,
    renderResponses(config, entries),
  );
}

/**
 * All user prompts (original + follow-ups) joined, for the consolidator's {{PROMPT}}.
 *
 * The consolidator is not sent the images, whether or not it could see them.
 * Its job is to weigh the answers, and one that looks for itself answers the
 * question a second time instead. It is told there were some, or members
 * describing a picture read as members inventing one.
 */
export function joinedPrompts(entries: TranscriptEntry[]): string {
  const prompts = entries.filter((e) => e.kind === 'user')
    .map((e) => withImageNote(e.text.trim(), e.images, ', which every member was shown and you are not'));
  if (prompts.length <= 1) return prompts[0] ?? '';
  return prompts[0] + prompts.slice(1).map((p) => `\n\nFOLLOW-UP:\n${p}`).join('');
}

/**
 * Chat history for one member across rounds: each user prompt as a user message,
 * followed by that member's latest good response in the round (assistant).
 * Ends with the latest user prompt awaiting a response.
 */
export function buildMemberHistory(
  entries: TranscriptEntry[],
  memberIndex: number,
  ballot?: string[],
  systemPrompt?: string,
): ChatMessage[] {
  const msgs: ChatMessage[] = [];
  // Ahead of the history, as everywhere else. Absent for a member with no
  // persona, so the default council behaviour - the bare prompt, nothing to
  // make one member's answer incomparable with another's - is unchanged.
  if (systemPrompt?.trim()) msgs.push({ role: 'system', content: systemPrompt.trim() });
  let pendingResponse: string | null = null;
  const flush = () => {
    if (pendingResponse !== null) {
      msgs.push({ role: 'assistant', content: stripThink(pendingResponse) });
      pendingResponse = null;
    }
  };
  for (const e of entries) {
    if (e.kind === 'user') {
      flush();
      msgs.push({ role: 'user', content: e.text, ...(e.images?.length ? { images: [...e.images] } : {}) });
    } else if (e.kind === 'participant' && e.memberIndex === memberIndex && isFinishedTurn(e)) {
      pendingResponse = e.text; // last one in the round wins (reruns)
    }
  }
  // pendingResponse after the final user prompt is intentionally dropped -
  // the member is about to (re)answer that prompt.

  /*
   * In ballot mode the instruction rides on the LAST user message rather than a
   * system message. Two reasons: a member's history may already carry rounds of
   * its own answers, and instructions that arrive as a system prompt are the
   * first thing dropped when Ollama truncates an overlong prompt from the front.
   * Attached to the live question, it survives as long as the question does.
   */
  if (ballot?.length) {
    const lastUser = msgs.filter((m) => m.role === 'user').at(-1);
    if (lastUser) lastUser.content += ballotInstruction(ballot);
  }
  return msgs;
}

/**
 * One member's answer, carried into a chat with that member alone.
 *
 * A council answer you want to argue with has nowhere to go: a follow-up
 * round asks every member again, and forking keeps it a council. This builds
 * the chat that member would have been in - its seat's model, settings,
 * persona and the council's documents, and the transcript exactly as
 * buildMemberHistory hands it to that member: every prompt up to the chosen
 * answer, its own latest finished answer in each earlier round, and the
 * chosen answer itself last. Other members' answers are not there, because
 * the member never saw them; the next message is a reply to this answer and
 * nothing else.
 *
 * Member answers only. A consolidator was never asked the question on its
 * own - it was handed every answer through a template - so a chat holding
 * the prompt and its synthesis would be missing the very answers it was
 * synthesising, and anything asked about them would be answered from nothing.
 */
export function memberChat(
  config: CouncilConfig,
  entries: TranscriptEntry[],
  entryId: string,
  newId: () => string,
): { chat: ChatConfig; entries: TranscriptEntry[] } {
  const cut = entries.findIndex((e) => e.id === entryId);
  if (cut < 0) throw new InputError('that entry is not part of this session', 404);
  const target = entries[cut];
  if (target.kind === 'consolidation') {
    throw new InputError('a consolidation cannot be continued as a chat - the consolidator was handed every answer at once, and a chat with it would not have them');
  }
  const seat = target.memberIndex ?? -1;
  if (target.kind !== 'participant' || seat < 0) throw new InputError('only a council member\'s answer can be continued in a chat');
  if (!isFinishedTurn(target)) throw new InputError('that answer did not finish - re-run the member first');
  const member = config.members[seat];
  if (!member) throw new InputError('that answer\'s seat is no longer in this council\'s config');

  const out: TranscriptEntry[] = [];
  let pending: TranscriptEntry | null = null;
  const flush = () => {
    if (!pending) return;
    out.push({
      id: newId(),
      ts: pending.ts,
      kind: 'participant',
      speaker: member.model,
      model: pending.model ?? member.model,
      ...(pending.host ? { host: pending.host } : {}),
      text: pending.text,
      ...(pending.stats ? { stats: { ...pending.stats } } : {}),
      ...(pending.truncated ? { truncated: true } : {}),
    });
    pending = null;
  };
  // Up to and including the chosen answer: a re-run that came after it in the
  // same round, and every later round, belong to a conversation it never had.
  for (const e of entries.slice(0, cut + 1)) {
    if (e.kind === 'user') {
      flush();
      out.push({
        id: newId(), ts: e.ts, kind: 'user', speaker: 'You', text: e.text,
        ...(e.images?.length ? { images: [...e.images] } : {}),
      });
    } else if (e.kind === 'participant' && e.memberIndex === seat && (e === target || isFinishedTurn(e))) {
      pending = e; // last one in the round wins, as in buildMemberHistory
    }
  }
  flush();

  const chat: ChatConfig = { endpointId: member.endpointId, model: member.model };
  if (member.params && Object.keys(member.params).length) chat.params = { ...member.params };
  if (member.personaId) chat.personaId = member.personaId;
  if (config.documentIds?.length) chat.documentIds = [...config.documentIds];
  return { chat, entries: out };
}
