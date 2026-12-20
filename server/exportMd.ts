// Session → readable markdown.
import { safeName, type ZipFile } from './zip.ts';
import type { ChatConfig, CouncilConfig, ImageRef, Persona, PipelineConfig, RoundtableConfig, Session } from './types.ts';
import { tallyBallot, tallyToMarkdown } from './vote.ts';
import { buildSystemPrompt } from './chat.ts';
import { hiddenName, responseName } from './council.ts';

/*
 * Close a code fence the model left open.
 *
 * Entry text went into the document raw, so one unbalanced ``` in any reply
 * swallowed everything after it into a code block when rendered - the rest of
 * that answer, every later turn, the whole tail of the export.
 */
function balanceFences(text: string): string {
  const fences = text.match(/^[ \t]*```/gm)?.length ?? 0;
  return fences % 2 === 0 ? text : text + '\n```';
}

/*
 * Split reasoning out of an entry so it can be shown as such.
 *
 * <think> blocks were exported verbatim, and a markdown renderer treats them as
 * an unknown HTML tag: the reasoning DISAPPEARS in rendered output, or bleeds
 * into the answer with no delimiter in raw text. A blockquote is visible in both
 * and needs no HTML.
 */
function splitThinking(text: string): { thinking: string[]; body: string } {
  const thinking: string[] = [];
  const body = text
    .replace(/<think>([\s\S]*?)(?:<\/think>|$)/g, (_m, t: string) => {
      if (t.trim()) thinking.push(t.trim());
      return '';
    })
    .trim();
  return { thinking, body };
}

/*
 * `reasoning: false` drops <think> blocks from the output.
 *
 * Not a size optimisation. Reasoning is the model talking to itself, and when
 * an export is being fed to another model it is context spent on deliberation
 * that already reached its conclusion in the text below it. Kept by default,
 * because when a person is the reader the reasoning is often the interesting
 * part.
 */
export interface ExportOptions {
  reasoning?: boolean;
  /*
   * `prompt: false` leaves out what was asked - the user's turns. For a set of
   * answers being taken away to review, the prompt is often the same few
   * paragraphs at the top of every file, read once already.
   */
  prompt?: boolean;
}

const CLOSE_UPS = ', sent with close-ups of its four corners';

/**
 * One line per image under the turn it was attached to. A single markdown file
 * has nowhere to put a picture, so it says so, rather than leave the reader to
 * wonder what everyone is describing.
 */
function imageLines(images: ImageRef[] | undefined, where: (ref: ImageRef) => string): string[] {
  const lines: string[] = [];
  for (const ref of images ?? []) {
    // Close-ups get a mention on their image's line. Four more lines would read
    // as four more pictures.
    if (ref.part) {
      if (!lines.at(-1)?.endsWith(CLOSE_UPS)) lines.push((lines.pop() ?? '') + CLOSE_UPS);
      continue;
    }
    const label = ref.label ? ` "${ref.label}",` : '';
    lines.push(`- Image attached:${label} \`${ref.name.replaceAll('`', "'")}\`, ${ref.width} x ${ref.height} (${where(ref)})`);
  }
  return lines;
}

export function sessionToMarkdown(
  session: Session, personas: Persona[] = [], opts: ExportOptions = {},
): string {
  const lines: string[] = [];
  lines.push(`# ${session.title}`);
  lines.push('');
  lines.push(`- Mode: ${session.mode}`);
  lines.push(`- Created: ${session.createdAt}`);
  lines.push(`- Status: ${session.status}`);
  if (session.tags?.length) lines.push(`- Tags: ${session.tags.join(', ')}`);
  // Provenance, so a forked transcript is not mistaken for the whole story.
  if (session.forkedFrom) {
    lines.push(`- Forked from: ${session.forkedFrom.title} (at entry ${session.forkedFrom.entryId})`);
  }
  lines.push('');

  if (session.mode === 'council') {
    const c = session.config as CouncilConfig;
    lines.push(`Members: ${c.members.map((m) => m.model).join(', ')}`);
    /*
     * What HAPPENED, not what was configured. The consolidator is recorded on
     * every council even when consolidation is switched off, because the
     * session view can still run it later - so printing it unconditionally
     * announced a synthesis that was never written. A reader then hunts for it
     * at the end of the document and finds the last member's answer sitting
     * where a synthesis would be, which is exactly how one gets mistaken for
     * the other. Costly on a long export, where nobody scrolls back to check.
     */
    const synthesised = session.entries.some((e) => e.kind === 'consolidation');
    lines.push(synthesised
      ? `Consolidator: ${c.consolidator.model}`
      : 'Consolidator: none - no consolidation was run. Every section below is one '
        + 'member answering the prompt independently; there is no synthesis.');
    if (c.ballot?.length) {
      lines.push('');
      lines.push(tallyToMarkdown(tallyBallot(c.ballot, session.entries)).trimEnd());
    }
  } else if (session.mode === 'chat') {
    const c = session.config as ChatConfig;
    lines.push(`Model: ${c.model}`);
    /*
     * The WHOLE prompt - persona, memory and session layers - not just the
     * free-text field. The gap was found from the other side: a transcript
     * where the model plainly knew things, exported with no trace of how it
     * knew them. Rendered at export time and marked as such, because a
     * persona's memories evolve and earlier turns in this same transcript
     * may have been sent an earlier version.
     */
    const sys = buildSystemPrompt(c, personas);
    if (sys) {
      lines.push('');
      lines.push('## System prompt');
      lines.push('');
      if (c.personaId) {
        lines.push('*(as rendered at export time - memories evolve, so earlier turns may have been sent an earlier version)*');
        lines.push('');
      }
      lines.push(sys);
    }
  } else if (session.mode === 'pipeline') {
    const c = session.config as PipelineConfig;
    lines.push(`Stages: ${c.stages.map((s, i) => `${i + 1}. ${s.name?.trim() || s.model}`).join(' → ')}`);
  } else {
    const c = session.config as RoundtableConfig;
    lines.push(`Participants: ${c.participants.map((p) => `${p.name} (${p.model})`).join(', ')}`);
    if (c.scenario.trim()) {
      lines.push('');
      lines.push('## Scenario');
      lines.push('');
      lines.push(c.scenario.trim());
    }
  }
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const e of session.entries) {
    if (e.kind === 'user' && opts.prompt === false) continue;
    const label =
      e.kind === 'consolidation'
        // In a chat the consolidation is a summary written for memory; the
        // word "consolidation" there would send a reader looking for members.
        ? `${session.mode === 'chat' ? 'Summary' : 'Consolidation'} - ${e.speaker}${e.namesHidden ? ' (not told the model names)' : ''}`
        : e.model && e.speaker !== e.model
          ? `${e.speaker} (${e.model})`
          : e.speaker;
    const letter = hiddenName(session, e);
    lines.push(`### ${letter ? `${letter} - ` : ''}${label}`);
    if (e.kind === 'error') lines.push(`> ⚠ error: ${e.error ?? 'unknown'}`);
    // Marked for the same reason the UI marks it: an incomplete turn read as a
    // finished one in an exported transcript, with nothing to say otherwise.
    else if (e.error === 'cancelled') lines.push('> ⚠ stopped part-way - this turn is incomplete');
    else if (e.error === 'skipped') lines.push('> ⚠ skipped part-way - this turn is incomplete');
    else if (e.error === 'looping') lines.push('> ⚠ stopped because it had started repeating itself - this turn is incomplete');
    lines.push('');
    // A person's own words are never reasoning output; leave them exactly as
    // typed, tags and all.
    const { thinking, body } = e.kind === 'user'
      ? { thinking: [] as string[], body: e.text.trim() }
      : splitThinking(e.text);
    if (opts.reasoning !== false) {
      for (const t of thinking) {
        lines.push('> **reasoning**');
        for (const l of t.split('\n')) lines.push(('> ' + l).trimEnd());
        lines.push('');
      }
    }
    lines.push(balanceFences(body));
    lines.push('');
    if (e.images?.length) lines.push(...imageLines(e.images, () => 'not in this file'), '');
  }
  return lines.join('\n');
}

/**
 * A council split into one markdown file per answer, for feeding them to
 * something else separately.
 *
 * The motivating case: ten members over a large document, where each member
 * restating the source in its own words IS the value rather than noise, and a
 * consolidator - especially a weaker one - would flatten exactly the
 * differences worth reading. One combined export is also simply too big to
 * hand to a model in one piece.
 *
 * Every file repeats the prompt. They are going to be read apart from each
 * other, and an answer without its question is a document nobody can check -
 * unless the reader asks for it to be left out (`prompt: false`).
 *
 * `images` are the files councilImages made, so that each answer can point at
 * the ones that belong to its question.
 */
export function councilToFiles(
  session: Session, opts: ExportOptions & { images?: Map<string, ZipFile> } = {},
): Array<{ name: string; text: string }> {
  const asked = session.entries.find((e) => e.kind === 'user');
  const prompt = asked?.text?.trim() ?? '';
  const answers = session.entries.filter((e) => e.kind === 'participant' || e.kind === 'consolidation');
  const seen = new Map<string, number>();

  return answers.map((e, i) => {
    const { thinking, body } = splitThinking(e.text);
    const isSynthesis = e.kind === 'consolidation';
    const lines: string[] = [];
    lines.push(`# ${isSynthesis ? 'Consolidation' : 'Council member'}: ${e.speaker}`);
    lines.push('');
    lines.push(`- Session: ${session.title}`);
    lines.push(`- Model: ${e.model ?? e.speaker}`);
    // These files are read apart, so the letters need their key in each one.
    const letter = hiddenName(session, e);
    if (letter) lines.push(`- In the consolidation: ${letter}`);
    if (e.namesHidden) {
      const key = (session.config as CouncilConfig).members.map((m, n) => `${responseName(n)} is ${m.model}`);
      lines.push(`- Not told the model names: ${key.join(', ')}`);
    }
    lines.push(`- Exported: ${session.updatedAt}`);
    if (e.error) {
      lines.push(`- ⚠ ${e.error === 'cancelled' ? 'stopped part-way - incomplete'
        : e.error === 'looping' ? 'stopped because it had started repeating itself - incomplete'
          : e.error}`);
    }
    // Hitting the output cap is not an error, but a reader comparing answers
    // has to know which ones were cut off rather than finished.
    if (e.truncated) lines.push('- ⚠ stopped at its output limit, not because it had finished');
    lines.push('');
    if (prompt && opts.prompt !== false) {
      lines.push('## Prompt');
      lines.push('');
      lines.push(prompt);
      lines.push('');
      if (asked?.images?.length) {
        lines.push(...imageLines(asked.images, (ref) => opts.images?.get(ref.id)?.name ?? 'not in this archive'), '');
      }
      lines.push('---');
      lines.push('');
    }
    if (opts.reasoning !== false && thinking.length) {
      lines.push('## Reasoning');
      lines.push('');
      for (const t of thinking) {
        for (const l of t.split('\n')) lines.push(('> ' + l).trimEnd());
        lines.push('');
      }
    }
    lines.push('## Answer');
    lines.push('');
    /*
     * A thinking model that hits its output cap mid-reasoning produces an
     * entry that is ALL reasoning and no answer. Exported with reasoning
     * dropped, that became a file with an empty Answer section and nothing to
     * explain it - which reads as a model that said nothing, rather than one
     * that was cut off before it got to the point.
     *
     * Said for how it actually ended. It used to say "hit its output limit"
     * whatever happened, so a member skipped by hand at 60,000 tokens of
     * reasoning was exported as one that ran out of budget.
     */
    if (!body.trim()) {
      const why = e.error === 'looping' ? 'it was stopped when its reasoning started repeating itself'
        : e.error === 'skipped' ? 'it was skipped before it wrote an answer'
          : e.error === 'cancelled' ? 'it was stopped before it wrote an answer'
            : 'this turn hit its output limit before writing an answer';
      lines.push(thinking.length
        ? `_(nothing but reasoning - ${why}.`
          + (opts.reasoning === false ? ' Re-export with reasoning included to see how far it got.)_' : ')_')
        : '_(empty)_');
    } else {
      lines.push(balanceFences(body));
    }
    lines.push('');

    /*
     * Numbered by position so the archive lists in run order rather than
     * alphabetically, and suffixed on a repeat: the same model can sit twice
     * in one council, which is what the clone button is for, and two files
     * called the same thing is one file.
     */
    const base = safeName(e.model ?? e.speaker);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const ordinal = String(i + 1).padStart(2, '0');
    const suffix = n > 1 ? `-${n}` : '';
    return {
      name: `${ordinal}-${isSynthesis ? 'consolidation-' : ''}${base}${suffix}.md`,
      text: lines.join('\n'),
    };
  });
}

/**
 * Every image a council was asked about, as files for the same archive, keyed
 * by image id. Follow-up rounds' included, though the answer files quote only
 * the opening prompt: the archive is what you keep once the session is deleted.
 */
export function councilImages(session: Session, load: (ref: ImageRef) => Buffer | undefined): Map<string, ZipFile> {
  const files = new Map<string, ZipFile>();
  for (const ref of session.entries.flatMap((e) => e.images ?? [])) {
    const data = load(ref);
    if (!data) continue;
    // Numbered, because everything pasted from a clipboard is called image.png.
    // The extension is the stored one: a .webp was converted on its way in.
    const base = safeName(ref.name.replace(/\.[a-z0-9]{1,5}$/i, ''));
    const ordinal = String(files.size + 1).padStart(2, '0');
    const part = ref.part ? `-${ref.part.replace(' ', '-')}` : '';
    files.set(ref.id, { name: `images/${ordinal}-${base}${part}${ref.type === 'image/png' ? '.png' : '.jpg'}`, data });
  }
  return files;
}
