// Inference clients: model discovery + streaming chat for Ollama and
// OpenAI-compatible (llama.cpp server) endpoints. Zero dependencies.
import type { ChatMessage, Endpoint, GenParams, Reasoning, StreamResult } from './types.ts';
import { errorText, longRequest } from './longrequest.ts';

const IDLE_TIMEOUT_MS = 120_000; // abort if no bytes arrive for this long mid-stream
/*
 * Budget for the first byte, which covers loading the model and processing the
 * prompt on the remote box. Generous rather than absent: the run slot is a
 * shared resource, so a box that never answers must not hold it forever.
 *
 * ONE budget, from sending the request to the first byte of the reply, however
 * the server splits that wait. Ollama holds its headers until the first token,
 * so the whole wait happens inside doPost; llama.cpp sends headers at once and
 * the wait happens inside the first read. Timing the two separately gave
 * llama.cpp the full budget and Ollama none of it (see longrequest.ts).
 *
 * An hour, because prompt reading is what this covers and it is slow on models
 * that spill into system RAM: 45 to 170 tokens a second measured on large MoEs
 * behind a 24 GB card, so a 66K-token document takes 7 to 25 minutes before the first
 * token, and a full 128K window nearly an hour on the slowest. Ten minutes
 * fitted neither. Cancel still ends the wait at any point.
 */
const FIRST_BYTE_TIMEOUT_MS = 60 * 60 * 1000;
const noFirstToken = () => new Error(
  `no first token after ${FIRST_BYTE_TIMEOUT_MS / 60_000} minutes of loading the model and reading the prompt - giving up`,
);

export async function discoverModels(endpoint: Endpoint): Promise<string[]> {
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  try {
    if (endpoint.kind === 'ollama') {
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: any = await res.json();
      return (data.models ?? []).map((m: any) => String(m.name)).sort();
    } else {
      const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: any = await res.json();
      return (data.data ?? []).map((m: any) => String(m.id)).sort();
    }
  } catch (err: any) {
    const why = err?.name === 'TimeoutError' ? 'timed out' : (err?.message ?? String(err));
    throw new Error(`Cannot reach ${endpoint.name} (${base}): ${why} - is the box on?`);
  }
}

/*
 * What /api/show tells us about a model. `ollama show` has no privileged local
 * access - the CLI is a client of this same endpoint - so everything it prints
 * is available here, and until now all of it but the two context numbers was
 * read and thrown away.
 *
 * The rest is worth keeping because it explains behaviour: a heavily quantized
 * model that loses the thread mid-answer, a `thinking` capability that accounts
 * for a turn spending most of its budget invisibly, a Modelfile temperature
 * someone set months ago and forgot.
 */
export interface ModelInfo {
  contextLength: number | null; // trained maximum
  numCtx: number | null; // Modelfile-configured window (null = Ollama server default, usually 4096)
  quantization: string | null;  // "Q4_K_M"
  parameterSize: string | null; // "33.4B"
  capabilities: string[];       // completion, tools, vision, thinking
  /*
   * The reasoning settings a seat can actually choose for this model, besides
   * leaving it to the model. Fewer than two means there is nothing to choose.
   *
   * Ollama 0.35 and later state them outright for the models it renders itself
   * (`thinking.values` in /api/show), and that is used as given. For the rest -
   * every model whose prompt is built from the chat template in its GGUF file -
   * they are read from the template, because a setting the template does not
   * read is silently dropped. Measured on a 3090 under Ollama 0.40.11:
   *  - "off" works only where the template reads enable_thinking. flint and
   *    LFM2.5 from Hugging Face and deepseek-r1:32b wrote identical reasoning
   *    with think:false and think:true; the unsloth Qwen3.8 wrote none.
   *  - levels exist only where the template reads reasoning_effort (or, in
   *    Ollama's own Go templates, ThinkLevel), and only the ones it names.
   *    Hy-Memory's knows low and high and turns anything else - medium
   *    included - into no thinking at all.
   *  - gpt-oss reasons whatever it is told: under 0.32.9 it wrote the same 118
   *    characters of reasoning with thinking off as on. Known by family, since
   *    nothing in its template says the channel cannot be closed.
   */
  thinkChoices: Reasoning[];
  /** The model's own default where Ollama states it ('on', 'medium'), else null. */
  thinkDefault: string | null;
  /*
   * Parameters the MODELFILE sets, not the effective values. An unset
   * temperature is absent here and Ollama's own default applies - so "no
   * temperature" means default, never zero. Reporting a guess would be worse
   * than reporting nothing.
   */
  params: Record<string, string>;
}

/**
 * Parse Ollama's POST /api/show response: trained max lives in
 * model_info["<arch>.context_length"], Modelfile num_ctx in the parameters text.
 */
export function parseModelInfo(data: any): ModelInfo {
  let contextLength: number | null = null;
  for (const [key, value] of Object.entries(data?.model_info ?? {})) {
    if (key.endsWith('.context_length') && typeof value === 'number') {
      contextLength = value;
      break;
    }
  }
  /*
   * The parameters block is column-padded text, not JSON:
   *     num_ctx                        262144
   *     stop                           "<|im_end|>"
   * One key per line, value is the rest. A key can repeat (stop, notably), so
   * later values join rather than overwrite - dropping all but the last stop
   * sequence would misrepresent the model.
   */
  const paramText: string = typeof data?.parameters === 'string' ? data.parameters : '';
  const params: Record<string, string> = {};
  for (const line of paramText.split('\n')) {
    const m = line.match(/^\s*(\S+)\s+(.*?)\s*$/);
    if (!m) continue;
    params[m[1]] = params[m[1]] ? `${params[m[1]]} ${m[2]}` : m[2];
  }
  const numCtx = /^\d+$/.test(params.num_ctx ?? '') ? parseInt(params.num_ctx, 10) : null;

  const det = data?.details ?? {};
  return {
    contextLength,
    numCtx,
    quantization: typeof det.quantization_level === 'string' ? det.quantization_level : null,
    parameterSize: typeof det.parameter_size === 'string' ? det.parameter_size : null,
    capabilities: Array.isArray(data?.capabilities) ? data.capabilities.map(String) : [],
    ...reasoningChoices(data),
    params,
  };
}

const LEVELS = ['low', 'medium', 'high'] as const;

/** See ModelInfo.thinkChoices: Ollama's own statement wins, else the template is read. */
function reasoningChoices(data: any): { thinkChoices: Reasoning[]; thinkDefault: string | null } {
  const label = (v: unknown): string => (v === false ? 'off' : v === true ? 'on' : String(v));
  const known = (v: string): v is Reasoning => v === 'off' || v === 'on' || (LEVELS as readonly string[]).includes(v);
  const stated = data?.thinking;
  if (stated && Array.isArray(stated.values)) {
    return {
      thinkChoices: stated.values.map(label).filter(known),
      thinkDefault: stated.default === undefined || stated.default === null ? null : label(stated.default),
    };
  }
  const caps: unknown[] = Array.isArray(data?.capabilities) ? data.capabilities : [];
  if (!caps.includes('thinking')) return { thinkChoices: [], thinkDefault: null };
  const t: string = typeof data?.template === 'string' ? data.template : '';
  const jinja = data?.template_source === 'gguf_chat_template' || t.includes('{%');
  let levels: Reasoning[] = [];
  if (/\bThinkLevel\b/.test(t)) {
    levels = [...LEVELS];
  } else if (/\breasoning_effort\b/.test(t)) {
    // Only the levels the template names; one that names none takes all three.
    const named = LEVELS.filter((l) => new RegExp(`['"]${l}['"]`).test(t));
    levels = named.length ? named : [...LEVELS];
  }
  const off = data?.details?.family !== 'gptoss' && (!jinja || /\benable_thinking\b/.test(t));
  const choices: Reasoning[] = off ? ['off'] : [];
  choices.push(...(levels.length ? levels : ['on' as const]));
  return { thinkChoices: choices, thinkDefault: null };
}

/**
 * The seat's reasoning choice as Ollama's `think` field: false, true, or a
 * level string. undefined means leave the field out, so the model's own
 * default applies. Anything unrecognised is also left out rather than sent -
 * a stored value from an older or edited config must not become an error.
 */
export function thinkParam(reasoning: unknown): boolean | 'low' | 'medium' | 'high' | undefined {
  switch (reasoning) {
    case 'off': return false;
    case 'on': return true;
    case 'low':
    case 'medium':
    case 'high':
      return reasoning;
    default: return undefined;
  }
}

/*
 * Cached so the context meter does not pay an /api/show round trip on every
 * turn - but no longer cached FOREVER. A Modelfile is not immutable:
 * measure-ctx.sh --apply bakes a new num_ctx into the model on the box, and a
 * forever-cache kept reporting the pre-bake default until the server was
 * restarted. Deleting and re-adding the endpoint did not help, because the key
 * is the base URL and model name, which a re-add does not change - exactly the
 * recovery a reasonable person tries first. Five minutes keeps the per-turn
 * saving; clearModelInfoCache() covers "I just changed it, ask again".
 */
const MODEL_INFO_TTL_MS = 5 * 60 * 1000;
const modelInfoCache = new Map<string, { info: ModelInfo; at: number }>();

export function clearModelInfoCache(): void {
  modelInfoCache.clear();
}

/** Context info for a model (Ollama only; cached). Returns null when unavailable. */
export async function getModelInfo(endpoint: Endpoint, model: string): Promise<ModelInfo | null> {
  if (endpoint.kind !== 'ollama') return null;
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  const key = `${base}|${model}`;
  const cached = modelInfoCache.get(key);
  if (cached && Date.now() - cached.at < MODEL_INFO_TTL_MS) return cached.info;
  try {
    const res = await fetch(`${base}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const info = parseModelInfo(await res.json());
    modelInfoCache.set(key, { info, at: Date.now() });
    return info;
  } catch {
    return null;
  }
}

export interface StreamChatArgs {
  endpoint: Endpoint;
  model: string;
  messages: ChatMessage[];
  params?: GenParams;
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  onFirstToken?: () => void;
}

export async function streamChat(args: StreamChatArgs): Promise<StreamResult> {
  return args.endpoint.kind === 'ollama' ? streamOllama(args) : streamOpenAi(args);
}

/**
 * Reads a byte stream and yields complete text lines, handling chunk
 * boundaries that split lines (or multi-byte chars) arbitrarily.
 */
export async function* readLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  /** What is left of FIRST_BYTE_TIMEOUT_MS after the wait for headers. */
  firstByteBudgetMs = FIRST_BYTE_TIMEOUT_MS,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let gotFirstByte = false;
  try {
    while (true) {
      /*
       * The FIRST read gets its own, much longer budget.
       *
       * Racing every read against the same 120s idle timer included the first
       * one - and a server that sends response headers before it starts
       * generating (llama.cpp's SSE does, and so does our own mock) spends the
       * model load and the prompt processing inside that first read. Loading a
       * 30B from cold disk past 120 seconds is ordinary, so the run aborted with
       * "no data for 120s" while the UI was still truthfully saying "loading
       * model". The README promised exactly that would not happen.
       *
       * Not unbounded, though: a wedged box would otherwise hold the only run
       * slot until someone noticed and pressed Cancel.
       */
      const budget = gotFirstByte ? IDLE_TIMEOUT_MS : Math.max(firstByteBudgetMs, 0);
      const idle = new Promise<never>((_, reject) => {
        idleTimer = setTimeout(
          () => reject(gotFirstByte ? new Error(`no data for ${IDLE_TIMEOUT_MS / 1000}s - giving up`) : noFirstToken()),
          budget,
        );
      });
      const { done, value } = await Promise.race([reader.read(), idle]);
      clearTimeout(idleTimer);
      if (done) break;
      if (signal.aborted) break;
      gotFirstByte = true;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        yield buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
      }
    }
    /*
     * Flush the decoder. Every decode() above passes {stream: true}, which holds
     * back the bytes of a character split across chunks - so a stream that ended
     * mid-character left those bytes inside the decoder and they were simply
     * lost. The flush can also complete a final line, hence the loop.
     */
    buf += decoder.decode();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
    }
    // The last line has no newline to strip a CR from, so do it here too.
    if (buf.trim()) yield buf.replace(/\r$/, '');
  } finally {
    clearTimeout(idleTimer);
    reader.releaseLock();
    try {
      await body.cancel();
    } catch {}
  }
}

function buildOptions(params?: GenParams): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  if (params?.temperature !== undefined) o.temperature = params.temperature;
  if (params?.top_p !== undefined) o.top_p = params.top_p;
  if (params?.num_ctx !== undefined) o.num_ctx = params.num_ctx;
  if (params?.maxTokens !== undefined) o.num_predict = params.maxTokens;
  return o;
}

/**
 * Reasoning models arrive in two stream shapes: older templates put
 * "<think>...</think>" inline in content; modern Ollama (and DeepSeek-style
 * openai-compat servers) put reasoning in a SEPARATE field per chunk. This
 * normalizer folds the separate field back into the inline convention, so
 * everything downstream - live streaming, the collapse UI, context
 * stripping, exports - handles both shapes with one code path.
 *
 * Without it the separate-field shape was worse than silent: reasoning
 * deltas were dropped, and since onFirstToken only fired on content, the UI
 * said "loading model on remote box" for the entire reasoning phase.
 */
export function makeThinkNormalizer(push: (delta: string) => void): {
  thinking: (delta: string) => void;
  content: (delta: string) => void;
  finish: () => void;
} {
  let inThinking = false;
  return {
    thinking(delta: string) {
      if (!delta) return;
      if (!inThinking) {
        push('<think>');
        inThinking = true;
      }
      push(delta);
    },
    content(delta: string) {
      if (!delta) return;
      if (inThinking) {
        push('</think>\n');
        inThinking = false;
      }
      push(delta);
    },
    // A cancelled or thinking-only response must still close the tag, or the
    // collapse UI falls back to raw text.
    finish() {
      if (inThinking) {
        push('</think>');
        inThinking = false;
      }
    },
  };
}

/*
 * The two ways a message carries an image. Built field by field rather than
 * passed through: a ChatMessage's images also hold the file's name, which no
 * server needs and which is not ours to send.
 *
 * A message without images is sent exactly as it always was, plain string
 * content included, so nothing changes for a server that has never heard of
 * content parts.
 */
export function toOllamaMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.images?.length ? { images: m.images.map((i) => i.data ?? '') } : {}),
  }));
}

export function toOpenAiMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => ({
    role: m.role,
    content: m.images?.length
      ? [
          { type: 'text', text: m.content },
          ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.type};base64,${i.data ?? ''}` } })),
        ]
      : m.content,
  }));
}

async function streamOllama(args: StreamChatArgs): Promise<StreamResult> {
  const base = args.endpoint.baseUrl.replace(/\/+$/, '');
  const body: Record<string, unknown> = {
    model: args.model,
    messages: toOllamaMessages(args.messages),
    stream: true,
    options: buildOptions(args.params),
  };
  const keepAlive = args.params?.keep_alive ?? args.endpoint.defaultKeepAlive;
  if (keepAlive !== undefined) body.keep_alive = keepAlive;
  const think = thinkParam(args.params?.reasoning);
  if (think !== undefined) body.think = think;

  const started = Date.now();
  const res = await doPost(`${base}/api/chat`, body, args);
  const firstByteLeft = FIRST_BYTE_TIMEOUT_MS - (Date.now() - started);
  let text = '';
  let first = true;
  let evalCount: number | undefined;
  /*
   * Ollama's own generation time, excluding the model load. durationMs
   * below is wall clock, so on a cold model it charges a 6-second load
   * against 80 tokens and reports 12 tok/s for a model that generates at
   * 79. That is fine as "how long did this turn take" and wrong as a
   * RATE - and the rate is what a falling trend is read from.
   */
  let evalDurationMs: number | undefined;
  let doneReason: string | undefined;
  let aborted = false;
  const push = (delta: string) => {
    if (first) {
      first = false;
      args.onFirstToken?.(); // reasoning counts as the model being alive
    }
    text += delta;
    args.onDelta(delta);
  };
  const norm = makeThinkNormalizer(push);
  let sawDone = false;
  try {
    for await (const line of readLines(res.body!, args.signal, firstByteLeft)) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.error) throw new Error(String(obj.error));
      norm.thinking(obj.message?.thinking ?? '');
      norm.content(obj.message?.content ?? '');
      if (obj.done) {
        sawDone = true;
        evalCount = obj.eval_count;
        // Nanoseconds on the wire.
        if (typeof obj.eval_duration === 'number') evalDurationMs = obj.eval_duration / 1e6;
        // 'length' means it stopped because num_predict ran out, not because it
        // had finished - which is the difference the Continue button needs.
        doneReason = typeof obj.done_reason === 'string' ? obj.done_reason : undefined;
        break;
      }
    }
  } catch (err: any) {
    if (args.signal.aborted) aborted = true;
    else {
      // Carry the partial text out with the error. Throwing bare discarded
      // everything already streamed, so an idle timeout or a mid-stream
      // {"error":...} replaced the text the user was watching with an empty
      // error bubble. A user-initiated Stop kept its partial; a failure did not.
      norm.finish();
      throw Object.assign(err, { partialText: text });
    }
  }
  norm.finish();
  if (args.signal.aborted) aborted = true;
  /*
   * The stream ended without Ollama ever saying it was done.
   *
   * Every ordinary ending - finished, hit num_predict, hit a stop sequence -
   * arrives as a final frame carrying done_reason and eval_count. Reaching
   * here without one means the connection closed mid-generation: the runner
   * died, was OOM-killed, or the box went away. The text produced so far is
   * real and worth keeping, but presenting it as a completed answer is a lie,
   * and it is exactly what "the model just stopped mid-sentence" looks like
   * from the outside - no error, no marker, no token count.
   */
  if (!sawDone && !aborted) doneReason = 'incomplete';
  return { text, stats: { evalCount, evalDurationMs, durationMs: Date.now() - started }, aborted, doneReason };
}

async function streamOpenAi(args: StreamChatArgs): Promise<StreamResult> {
  const base = args.endpoint.baseUrl.replace(/\/+$/, '');
  const body: Record<string, unknown> = {
    model: args.model,
    messages: toOpenAiMessages(args.messages),
    stream: true,
  };
  if (args.params?.temperature !== undefined) body.temperature = args.params.temperature;
  if (args.params?.top_p !== undefined) body.top_p = args.params.top_p;
  if (args.params?.maxTokens !== undefined) body.max_tokens = args.params.maxTokens;

  const started = Date.now();
  const res = await doPost(`${base}/v1/chat/completions`, body, args);
  const firstByteLeft = FIRST_BYTE_TIMEOUT_MS - (Date.now() - started);
  let text = '';
  let first = true;
  let aborted = false;
  let openAiTruncated = false;
  const push = (delta: string) => {
    if (first) {
      first = false;
      args.onFirstToken?.();
    }
    text += delta;
    args.onDelta(delta);
  };
  const norm = makeThinkNormalizer(push);
  let sawDone = false;
  try {
    for await (const line of readLines(res.body!, args.signal, firstByteLeft)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { sawDone = true; break; }
      if (!payload) continue;
      const obj = JSON.parse(payload);
      if (obj.error) throw new Error(String(obj.error?.message ?? obj.error));
      const finish = obj.choices?.[0]?.finish_reason;
      // A finish_reason is the server declaring the turn over; not every
      // implementation bothers to follow it with [DONE].
      if (finish) sawDone = true;
      if (finish === 'length') openAiTruncated = true;
      const d = obj.choices?.[0]?.delta ?? {};
      // reasoning_content is the DeepSeek-style field; some servers say reasoning
      norm.thinking(d.reasoning_content ?? d.reasoning ?? '');
      norm.content(d.content ?? '');
    }
  } catch (err: any) {
    if (args.signal.aborted) aborted = true;
    else {
      norm.finish();
      throw Object.assign(err, { partialText: text }); // see streamOllama
    }
  }
  norm.finish();
  if (args.signal.aborted) aborted = true;
  // See streamOllama: a stream that stops without the server ever declaring
  // the turn finished is a dropped connection, not an answer.
  return {
    text, stats: { durationMs: Date.now() - started }, aborted,
    doneReason: openAiTruncated ? 'length' : (!sawDone && !aborted ? 'incomplete' : undefined),
  };
}

async function doPost(url: string, body: unknown, args: StreamChatArgs): Promise<Response> {
  /*
   * longRequest, not fetch: fetch drops any request whose headers take more
   * than five minutes, and Ollama's headers wait for the first token. The
   * first-byte budget is enforced here instead, for the part of the wait that
   * happens before headers; readLines gets whatever is left.
   */
  const firstByte = new AbortController();
  const timer = setTimeout(() => firstByte.abort(), FIRST_BYTE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await longRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([args.signal, firstByte.signal]),
    });
  } catch (err: any) {
    if (args.signal.aborted) throw err;
    if (firstByte.signal.aborted) throw noFirstToken();
    throw new Error(`Cannot reach ${args.endpoint.name} (${url}): ${errorText(err)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 500);
    } catch {}
    throw new Error(`${args.endpoint.name} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  if (!res.body) throw new Error('response had no body');
  return res;
}
