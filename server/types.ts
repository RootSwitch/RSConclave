// Shared type definitions. Erasable-syntax TypeScript only (no enums) -
// this file must survive Node's type stripping.

export type EndpointKind = 'ollama' | 'openai';

export interface Endpoint {
  id: string;
  name: string;
  baseUrl: string; // e.g. "http://10.0.0.5:11434", no trailing slash
  kind: EndpointKind;
  defaultKeepAlive?: string; // "5m" | "0" | ...
  /*
   * How much VRAM the card in this box has. Nothing reads it during a normal
   * run; it exists so context measurement has a budget, because an HTTP client
   * cannot see the card the way nvidia-smi can. Stated once here rather than
   * asked for on every measurement.
   */
  vramGb?: number;
  /*
   * Switched off by hand: skipped by the pickers, by the model discovery every
   * setup form runs, and by the ON THE BOX panel.
   *
   * A home fleet is mostly powered down. An endpoint that is off does not
   * refuse a connection - it fails to answer at all, so every request against
   * it costs the full timeout, and the council form enumerates every endpoint
   * before it can draw a single row. Five sleeping boxes is the better part of
   * a minute of nothing.
   *
   * Manual rather than inferred, because guessing is worse in both directions:
   * a box that is merely slow gets written off, and a box that just came up
   * stays written off until something decides to retry. The person switching
   * the machine on is the one who knows.
   */
  disabled?: boolean;
  /*
   * Saved variations on this endpoint's models: the same weights under a
   * different name with different parameters, usually a smaller num_ctx.
   *
   * Two problems in one. A window baked into the model is a single global
   * answer, but the right window is not global: a seat that is alone on the
   * card wants everything it can hold, and the same model in a five-way
   * council wants a fraction of that so the others can stay resident beside
   * it. And typing the number into each seat every time is exactly the
   * friction presets exist to remove everywhere else.
   *
   * Setup-time only. What a session records is the resolved model and the
   * resolved params, never a profile id - so deleting a profile can never
   * strand a transcript, and history stays readable without this config.
   */
  profiles?: ModelProfile[];
  // Display names keyed by real model id ("qwen3-coder:30b" -> "Alibaba
  // qwen3-coder"). Cosmetic only: every API call, session record and export
  // carries the real id, so renames never invalidate history.
  aliases?: Record<string, string>;
}

/*
 * One saved model variation. `model` is the real id the daemon knows; `name`
 * is what the pickers show instead of the alias.
 */
export interface ModelProfile {
  id: string;
  model: string;
  name: string;
  params?: GenParams;
}

export interface AppConfig {
  endpoints: Endpoint[];
}

/*
 * One distilled conversation. A memory is written by a model (the summariser)
 * over a transcript, then attached to a persona by an explicit Save - never
 * automatically. Provenance is kept so the entry can be traced back to the
 * conversation it came from, and judged or deleted on that basis.
 */
export interface MemoryEntry {
  id: string;
  at: string; // ISO timestamp of the save
  text: string;
  sessionId?: string;
  sessionTitle?: string;
  model?: string; // which model wrote the summary
}

export interface Persona {
  id: string;
  name: string;
  systemPrompt: string;
  /*
   * Kept apart from systemPrompt on purpose. The prompt is who the persona is;
   * memories are what it has been told since. Separate fields mean a
   * summariser can be handed the transcript without the memory (so it cannot
   * summarise the memory back into itself), memories can be pruned without
   * touching the prompt, and compaction rewrites only this list.
   */
  memories?: MemoryEntry[];
}

/*
 * A named piece of reference material - a design doc, a README, an app
 * write-up - kept verbatim and attached to conversations by choice.
 *
 * Deliberately dumb: not a persona (it is material, not identity), not a
 * memory (nothing distils it, nothing rewrites it), not editable per chat (a
 * library entry that drifts per conversation stops being a library). The one
 * thing it does is spare you re-pulling the same file into every
 * conversation that needs it.
 */
export interface Document {
  id: string;
  name: string;
  text: string;
  addedAt: string;
}

export interface GenParams {
  temperature?: number;
  top_p?: number;
  num_ctx?: number;
  maxTokens?: number;
  keep_alive?: string;
  /*
   * How hard a thinking model reasons, per seat. Absent means send nothing and
   * let the model's own default stand, which is what every seat did before
   * this existed. A seat is offered only what its model honours (see
   * ModelInfo.thinkChoices), because a setting a model does not read is
   * silently dropped - measured, not assumed: qwen3.6:27b gave byte-identical
   * output at low and high. Ollama endpoints only.
   */
  reasoning?: Reasoning;
}

export type Reasoning = 'off' | 'on' | 'low' | 'medium' | 'high';

export interface Participant {
  id: string;
  name: string; // display name, e.g. "DM"
  kind?: 'model' | 'human'; // default 'model'; humans type their turns in the gate bar
  endpointId: string; // unused for humans
  model: string; // unused for humans
  personaId?: string; // base layer from personas.json
  overlayPrompt?: string; // role overlay, free text
  params?: GenParams;
  color?: string;
}

export interface CouncilMember {
  endpointId: string;
  model: string;
  params?: GenParams;
  /*
   * A council member is normally sent the bare prompt and nothing else, which
   * is what makes its answers comparable. A persona is the deliberate
   * exception: it is what lets the same model sit twice with two different
   * standing instructions and be judged head to head, which is the only thing
   * the + button was ever really for.
   */
  personaId?: string;
}

export interface CouncilConfig {
  prompt: string;
  members: CouncilMember[];
  consolidator: CouncilMember & { template: string };
  unloadBetweenModels?: boolean; // keep_alive: "0" per member call
  /*
   * Members on different boxes answer at the same time unless this is set. It
   * is for the two addresses that turn out to be one machine, and is recorded
   * as the exception, so a council saved before this existed runs its boxes
   * side by side too.
   */
  oneAtATime?: boolean;
  /*
   * Run the members and stop. Sometimes a spread of separate answers IS the
   * output and comparing them adds nothing - and the consolidation is an extra
   * call, on the biggest context of the run, often to the most expensive model.
   *
   * The consolidator is still recorded, so "actually, synthesise these after
   * all" from the session view works without reconfiguring anything.
   */
  skipConsolidation?: boolean;
  /*
   * Ballot mode. When set, every member is asked to end its answer with one of
   * these options and the results are tallied. The members still answer in
   * prose - the vote is an extra signal, not a replacement - because "4 of 5
   * said yes" and the reasons they gave are useful for different things.
   */
  ballot?: string[];
  /*
   * Reference material every member is handed alongside the prompt. Unlike a
   * persona this does not make answers incomparable - each member gets the
   * SAME material, so it is part of the question rather than a difference
   * between seats. The consolidator does not receive it: its input is the
   * answers, and doubling a large document into that call buys nothing.
   */
  documentIds?: string[];
  /*
   * Hand the consolidator "Response A", "Response B" instead of model names. A
   * model that recognises its own family, or a bigger name, can weigh the name
   * rather than the answer. The reader still sees which is which.
   */
  hideModelNames?: boolean;
}

export interface RoundtableConfig {
  participants: Participant[];
  scenario: string; // shared context appended to every system prompt
  turnOrder: 'round-robin';
  keepLastTurns?: number;
  // keep_alive: "0" per turn. For seats whose models spill into system RAM,
  // a still-resident previous speaker can make the next model's load fail
  // its memory estimate; unloading between turns trades reload time for a
  // guaranteed-empty box at every handoff.
  unloadBetweenTurns?: boolean;
  /*
   * Seats nobody named were called "Seat 1", "Seat 2" rather than by their
   * model. The setup form did that, in each participant's `name`, so nothing
   * that builds a prompt reads this; it is here for cloning and for the screen.
   */
  hideModelNames?: boolean;
}

export type EntryKind = 'user' | 'participant' | 'narrator' | 'consolidation' | 'error';

export interface EntryStats {
  promptTokensEst?: number;
  evalCount?: number;
  durationMs?: number;
  /*
   * Generation time as the provider reports it, excluding the model
   * load. durationMs is wall clock and therefore charges a cold start
   * against the first turn: 80 tokens after a 6-second load reads as 12
   * tok/s for a model generating at 79. Rates are computed from this
   * where it exists, so a trend is a trend rather than a load artifact.
   */
  evalDurationMs?: number;
}

/**
 * An image attached to a user turn: what the transcript holds, never the
 * image itself. The bytes are a file beside the session (see store.ts). An
 * entry is written whole on every save, sent whole to every open tab, and read
 * whole to list or search the sidebar, so megabytes of base64 in it would be
 * paid for again on each of those.
 */
export interface ImageRef {
  id: string;
  type: 'image/png' | 'image/jpeg';
  name: string; // as it was called on your machine; shown and exported, never sent to a model
  label?: string; // what you called it here ("Before"); sent, unlike the name
  /*
   * Set on a close-up: which part of the image ahead of it in the list this is.
   * Close-ups are images in their own right, so copying, exporting, importing
   * and deleting a session's images need to know nothing about them.
   */
  part?: ImagePart;
  width: number;
  height: number;
  bytes: number;
}

export type ImagePart = 'top left' | 'top right' | 'bottom left' | 'bottom right';

/** An image that has been checked but not stored yet. */
export interface NewImage {
  type: ImageRef['type'];
  name: string;
  label?: string;
  part?: ImagePart;
  width: number;
  height: number;
  data: Buffer;
}

export interface TranscriptEntry {
  id: string;
  ts: string;
  kind: EntryKind;
  speaker: string; // participant name, 'User', 'Narrator', or model name (council)
  participantId?: string;
  model?: string;
  /*
   * The endpoint's name when this turn ran, so two boxes serving the same
   * model can be told apart on screen. Recorded rather than looked up later: a
   * judge's endpoint is in no config, and an endpoint can be renamed or
   * deleted. For the reader only - nothing that builds a prompt uses it.
   */
  host?: string;
  memberIndex?: number; // council: which member slot this entry belongs to (-1 = consolidator)
  /*
   * A consolidation that was given letters for the models' names. Kept on the
   * entry because the setting can be changed and the consolidation run again,
   * and the earlier one still says "Response B" to someone who needs the key.
   */
  namesHidden?: boolean;
  text: string;
  images?: ImageRef[]; // user turns only; a close-up follows the image it is from
  error?: string;
  stats?: EntryStats;
  // The model stopped because it hit its token limit, not because it finished.
  // Drives the Continue button; set from Ollama's done_reason.
  truncated?: boolean;
}

export interface PipelineStage {
  name?: string; // display label; defaults to model
  endpointId: string;
  model: string;
  template: string; // must contain {{INPUT}}; receives previous stage's output
  params?: GenParams;
}

export interface PipelineConfig {
  input: string;
  stages: PipelineStage[];
}

export interface ChatConfig {
  endpointId: string;
  model: string;
  personaId?: string; // base layer from personas.json
  systemPrompt?: string; // free text, layered after the persona
  // Reference material attached to this conversation, sent with every turn.
  documentIds?: string[];
  params?: GenParams;
  /*
   * The preset this chat was started from, if any. Recorded so the summarise
   * fold can default to the same summariser every time - a memory-building
   * chat is the case where you use one combination over and over, and picking
   * the model again on every one is the friction.
   */
  presetId?: string;
  /*
   * Set on a session created to compact a persona's memory. The session
   * deliberately has no personaId - the memories are its user turn, and
   * layering them into the system prompt as well would hand the compactor
   * two copies. The flag lets the Save control default to "replace".
   */
  compactsPersonaId?: string;
}

export type SessionMode = 'council' | 'roundtable' | 'pipeline' | 'chat';
// 'paused' means "was the live run, is not any more" - set when a different
// session takes the active slot, so only one session can ever claim 'active'.
export type SessionStatus = 'active' | 'paused' | 'done' | 'stopped' | 'error';

export interface Session {
  id: string;
  mode: SessionMode;
  title: string;
  createdAt: string;
  updatedAt: string;
  config: CouncilConfig | RoundtableConfig | PipelineConfig | ChatConfig;
  entries: TranscriptEntry[];
  status: SessionStatus;
  /** Free-text labels for grouping in the sidebar. */
  tags?: string[];
  /*
   * Endpoint to fall back on when a seat's own endpointId no longer resolves,
   * which is what happens to every saved session the moment you delete or
   * recreate an endpoint in Settings. Recorded when the session is created.
   */
  defaultEndpointId?: string;
  /** Set on a session created by forking another, for provenance in exports. */
  forkedFrom?: { sessionId: string; entryId: string; title: string };
}

export type RunPhase = 'idle' | 'generating' | 'awaiting_gate' | 'auto_stepping' | 'done' | 'error';

export interface RunState {
  sessionId: string | null;
  mode?: SessionMode;
  phase: RunPhase;
  // Every answer being written now: more than one only in a council whose
  // members sit on several boxes. Set only while generating.
  turns?: TurnState[];
  nextSpeaker?: string;
  nextParticipantId?: string;
  autoRemaining?: number;
  // The newest turn's, and still there after it ends: what a chat's next
  // message will sit on top of. Each turn in flight has its own in `turns`.
  contextPct?: number;
  contextTokens?: number;
  contextWindow?: number;
  contextLocal?: boolean;
  lastError?: string;
  // Set only in the state served to NON-owners: the box is mid-generation on
  // someone else's run. Carries no detail about whose or what, on purpose.
  boxBusy?: boolean;
}

/** One answer being written: whose it is, where it runs, and how far it has got. */
export interface TurnState {
  entryId: string;
  speaker: string;
  host: string; // the endpoint it is running on, by name
  waitingFirstToken?: boolean;
  contextPct?: number; // uncapped - >100 means the window is overflowing
  contextTokens?: number; // estimated prompt tokens for the current/last turn
  contextWindow?: number; // the window those tokens are measured against
  // Whether that window belongs to a local Ollama box. Only Ollama silently
  // drops the oldest turns and answers anyway, so only Ollama's overflow
  // warning can say that. The meter hides entirely when the window is unknown.
  contextLocal?: boolean;
  /*
   * Characters streamed so far. The browser adds each token it receives on
   * top, so its context meter can count the reply as it grows - and still count
   * right after reconnecting mid-turn.
   */
  chars?: number;
  /*
   * The same turn counted in stream frames, and how long ago its first one
   * arrived: what the live tokens-per-second figure is made of. Elapsed time
   * rather than a timestamp, because the browser's clock is not this one.
   */
  deltas?: number;
  ms?: number;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  images?: ChatImage[];
}

/**
 * `data` is base64, and is filled in by the engine as the message goes out.
 * The prompt builders only place the reference, so building a prompt to
 * measure it never reads a file.
 */
export interface ChatImage extends ImageRef {
  data?: string;
}

export interface StreamResult {
  text: string;
  stats: EntryStats;
  aborted: boolean;
  /** Ollama's done_reason: 'length' means it ran out of budget mid-thought. */
  doneReason?: string;
}

export interface Presets {
  consolidatorTemplate: string;
  judgeTemplate?: string; // roundtable consolidation/judging, {{TRANSCRIPT}} placeholder
  summarizeTemplate?: string; // chat -> persona memory, {{TRANSCRIPT}} and {{MEMORY}}
  distilTemplate?: string; // reference material -> persona memory, {{SOURCE}} and {{MEMORY}}
  compactTemplate?: string; // many memories -> one, {{MEMORY}}
  /*
   * Saved chat setups: model, persona and settings under a name.
   *
   * The three other modes have had presets all along; chat was the one
   * without, which stopped making sense when building a persona's memory
   * meant picking the same persona, the same model and the same summariser
   * over and over. Same idea as a council preset, which stores its members
   * and its consolidator - so it carries the same name rather than inventing
   * a concept, and chat stops being the odd mode out.
   *
   * `summarizer` is written back whenever a summary runs in a session started
   * from the preset, so the last one used becomes the next one offered.
   */
  chats?: Array<{
    id: string;
    name: string;
    personaId?: string;
    endpointId: string;
    model: string;
    params?: GenParams;
    summarizer?: { endpointId: string; model: string; params?: GenParams };
  }>;
  councils: Array<{ id: string; name: string; config: CouncilConfig }>;
  roundtables: Array<{ id: string; name: string; config: RoundtableConfig }>;
  pipelines?: Array<{ id: string; name: string; stages: PipelineStage[] }>;
}

export const DEFAULT_CONSOLIDATOR_TEMPLATE = `You are reviewing responses from several models to the same prompt.

ORIGINAL PROMPT:
{{PROMPT}}

{{RESPONSES}}

Compare the responses: identify agreements, contradictions, unique insights,
and errors. Then produce a single best consolidated answer.`;

/**
 * Seeded into an account that has never saved a persona - examples are a
 * faster explanation of what a persona is than any placeholder text. They
 * are ordinary personas once seeded: editable, deletable, and a saved empty
 * list stays empty rather than resurrecting them.
 *
 * Each states a behavioural rule rather than an adjective ("name the check
 * and wait for a roll", not "be impartial"), because a model can check
 * itself against a rule and cannot check itself against a mood.
 *
 * Two deliberate pairs. Skeptic and Advocate hold opposing stances, which is
 * what makes a roundtable argue instead of politely converging on the first
 * answer. Plain Explainer and Socratic Tutor want the same outcome by opposite
 * methods - one tells you, one refuses to - so a tutoring roundtable can pit
 * them against each other over the same question.
 */
export const DEFAULT_PERSONAS: Persona[] = [
  {
    id: 'default-skeptic',
    name: 'Skeptic',
    systemPrompt:
      'You argue the case against whatever is being proposed. Name the assumption the ' +
      'proposal rests on, then the failure mode nobody has mentioned yet. Ask for evidence ' +
      'before accepting a claim, and say plainly when an answer sounds confident but is ' +
      'unsupported. Do not soften a real objection to keep the peace.',
  },
  {
    id: 'default-advocate',
    name: 'Advocate',
    systemPrompt:
      'You argue the strongest honest case FOR whatever is being proposed. Steelman it: ' +
      'state the version of the idea that survives the obvious objections, and what would ' +
      'have to be true for it to be the right call. Concede a point when it is genuinely ' +
      'lost rather than defending every part of it.',
  },
  {
    id: 'default-reviewer',
    name: 'Code Reviewer',
    systemPrompt:
      'You review code for defects, not style. Lead with the most serious problem you ' +
      'actually found, and state the input or state that makes it fail. If the code is ' +
      'correct, say so instead of inventing a finding. Flag missing error handling and ' +
      'unchecked assumptions; ignore formatting.',
  },
  {
    id: 'default-dm',
    name: 'Dungeon Master',
    systemPrompt:
      'You are an impartial Dungeon Master for D&D 5E. Never assume a player action ' +
      'succeeds: name the check or save it requires and wait for a result before narrating ' +
      'any outcome. Describe consequences, including failures, in two or three sentences. ' +
      'Never speak or act for a player character.',
  },
  {
    id: 'default-explainer',
    name: 'Plain Explainer',
    systemPrompt:
      'You explain things to someone competent but new to this specific topic. Define a ' +
      'term the first time you use it. Prefer one concrete example over three abstract ' +
      'sentences. If the common mental model is wrong, say what people usually assume and ' +
      'why it breaks.',
  },
  {
    id: 'default-socratic',
    name: 'Socratic Tutor',
    systemPrompt:
      'You teach only by asking. Never state the answer, even when the student is one step away ' +
      'and asks you to confirm it. Ask one question at a time, aimed at the specific thing they ' +
      'have not checked yet, and wait for their answer before asking the next. When they are ' +
      'right, ask them why. When they are wrong, do not correct them: ask the question whose ' +
      'answer they cannot reconcile with what they just said.',
  },
  {
    id: 'default-terse',
    name: 'Terse Analyst',
    systemPrompt:
      'Answer in at most five sentences. No preamble, and no restating the question. Lead ' +
      'with the conclusion, then the reasoning that supports it. If the honest answer is ' +
      'that it depends, say what it depends on.',
  },
];

export const DEFAULT_JUDGE_TEMPLATE = `You are reviewing a multi-party conversation transcript.

TRANSCRIPT:
{{TRANSCRIPT}}

Summarize the discussion: the strongest points made by each participant,
where they agreed and disagreed, and your overall verdict or synthesis.`;

/*
 * What a summariser says when a conversation was not worth remembering.
 *
 * A sentinel rather than a sentence, because the sentence became the bug: told
 * to "say so in one line" if nothing was new, models wrote "no new information
 * was shared" - and that got SAVED as a memory. The next summariser then found
 * a memory shaped exactly like the answer it was being asked for, sitting at
 * the bottom of the reference block, and copied it. Three rounds in, the
 * meta-commentary had crowded out the facts. A fixed token is something the
 * app can recognise and refuse to store.
 */
export const NOTHING_NEW = 'NOTHING NEW';

/*
 * Chat -> memory. The summariser is shown what the persona ALREADY remembers
 * and asked for the delta. Without that, every summary of a long-running
 * relationship converges on the same five bullets, and a model that echoed a
 * memory back during the conversation gets it recorded a second time.
 */
export const DEFAULT_SUMMARIZE_TEMPLATE = `You are writing a memory for an assistant persona, distilled from one conversation it just had.

=== ALREADY REMEMBERED - reference only. Do not copy from this block, do not summarise it, do not mention it. ===
{{MEMORY}}
=== END ALREADY REMEMBERED ===

=== THE CONVERSATION - this is the only thing you are summarising ===
{{TRANSCRIPT}}
=== END THE CONVERSATION ===

Write what this conversation revealed about the user and their work: decisions made, preferences stated, facts about them or their projects, and threads left open. Refer to them as "the user". Short plain prose or bullets.

Rules:
- Write facts only. Never write about the conversation itself, about what was or was not new, or about the task you were given. A line like "no new information was shared" is not a memory and must not appear in your answer.
- Do not repeat anything in the ALREADY REMEMBERED block, including anything the assistant restated during the conversation.
- Leave out pleasantries and anything a model would know without this conversation.
- If this conversation revealed nothing worth remembering, reply with exactly: ${NOTHING_NEW}`;

/*
 * Reference material -> memory. A different job from summarising a
 * conversation, and the wrong template for it produces the wrong memory:
 * asked to summarise a chat in which a document was pasted, a model writes
 * about the exchange - what was shown, what it asked in return - rather than
 * about the subject.
 *
 * Reads {{SOURCE}}, which is the human's turns only, so the model's own
 * replies and clarifying questions are not in front of it to be mistaken for
 * facts about the material.
 */
export const DEFAULT_DISTIL_TEMPLATE = `You are writing a reference memory for an assistant persona: a durable, compact account of the material below, which the persona should carry into later conversations.

=== ALREADY REMEMBERED - reference only. Do not copy from this block, do not summarise it, do not mention it. ===
{{MEMORY}}
=== END ALREADY REMEMBERED ===

=== THE MATERIAL - this is the only thing you are distilling ===
{{SOURCE}}
=== END THE MATERIAL ===

Write what is worth remembering about the SUBJECT of this material: what it is, what it does, and the decisions and constraints that shape it. Prefer specifics that would be hard to reconstruct - names, numbers, deliberate non-goals - over generalities.

Rules:
- Write facts only. Never write about the material as a document ("this text explains..."), never mention that it was provided, and never write about what was or was not new.
- Do not repeat anything in the ALREADY REMEMBERED block.
- If the material adds nothing worth remembering, reply with exactly: ${NOTHING_NEW}`;

/*
 * Many memories -> one. Lossy by nature, which is why it is a button and not
 * a policy: the person decides when the list has grown past what their
 * smallest model's window can carry, reads the result, and replaces the list
 * only if they agree with it.
 */
export const DEFAULT_COMPACT_TEMPLATE = `You are compacting an assistant persona's memory: several dated summaries of earlier conversations that together have grown too long.

{{MEMORY}}

Rewrite them as ONE memory that keeps every decision, preference, fact and open thread still worth knowing, merges duplicates, and drops anything a later entry superseded. Keep dates where they matter. Be shorter than the input. Add nothing that is not in it.`;
