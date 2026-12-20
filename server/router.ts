// Minimal method+path router with JSON body handling.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { InputError } from './errors.ts';
import { MAX_IMAGE_BYTES, MAX_IMAGES } from './images.ts';

export type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
  query: URLSearchParams,
) => Promise<void> | void;

interface Route {
  method: string;
  segments: string[]; // ':name' segments are params
  handler: Handler;
}

const routes: Route[] = [];

export function route(method: string, pattern: string, handler: Handler): void {
  routes.push({ method, segments: pattern.split('/').filter(Boolean), handler });
}

/*
 * Body caps.
 *
 * One 10 MB cap for everything meant the two PUBLIC routes - login and setup -
 * would each buffer 10 MB from an unauthenticated client before looking at it,
 * and then hand the result to scrypt. A couple of hundred concurrent requests
 * was gigabytes held plus a saturated libuv threadpool, with every other fs and
 * crypto job queued behind the scrypt runs. Credentials are a few hundred bytes;
 * the cap should say so.
 */
const MAX_BODY = 1024 * 1024;
/** Public, unauthenticated routes: enough for a username and a password. */
export const SMALL_BODY = 4 * 1024;
/** The document library, which is saved whole. */
export const BIG_BODY = 10 * 1024 * 1024;
/** A message with every image it may carry, each a third bigger as base64. */
export const IMAGE_BODY = MAX_BODY + Math.ceil((MAX_IMAGES * MAX_IMAGE_BYTES * 4) / 3);
/**
 * A whole session with its images inline. Larger than one message because it
 * holds every message's, and still held in memory, so not without a limit.
 */
export const SESSION_BODY = 128 * 1024 * 1024;

/**
 * What a person sees when a request is over its cap. For anything typed or
 * pasted - a chat message, a council prompt or follow-up, a roundtable turn,
 * a pipeline input - this is the only size limit there is, so it has to say
 * what the limit is and where a bigger file goes. "body too large" said
 * neither, and it was never seen while a separate 200,000-character check
 * always answered first; see requireText in errors.ts.
 */
export function tooLargeMessage(max: number): string {
  const mb = max / (1024 * 1024);
  const size = mb >= 1 ? `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB` : `${Math.round(max / 1024)} KB`;
  if (max !== MAX_BODY) return `That is too large to send: the limit here is ${size}.`;
  return `That is too large to send: the limit is ${size} per message, about a million characters ` +
    'of plain text or roughly 250,000 tokens. A file that size fits in the document library ' +
    'in Settings, attached to the conversation instead of pasted.';
}

export function readJsonBody(req: IncomingMessage, max = MAX_BODY): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;

    // Refuse on the declared length before reading a byte, when it is declared.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      reject(new HttpError(413, tooLargeMessage(max)));
      return;
    }

    req.on('data', (c: Buffer) => {
      size += c.length;
      if (tooLarge) {
        /*
         * Already rejected. Draining lets the 413 reach the client (destroying
         * the socket here closed it first, so the client only saw a dropped
         * connection), but an unbounded drain means a chunked body can keep
         * streaming forever after the response. Give it a grace window, then
         * hang up. A fixed window rather than a multiple of the cap: the public
         * cap is 4 KB, and a client that is a little over deserves to read its
         * 413 rather than see the socket vanish.
         */
        if (size > max + 64 * 1024) req.destroy();
        return;
      }
      if (size > max) {
        tooLarge = true;
        chunks.length = 0; // stop holding what we read
        req.resume();
        reject(new HttpError(413, tooLargeMessage(max)));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * A body that may carry images beside its text.
 *
 * The images raise the cap, not the text: what is left once they are set aside
 * still has to fit in the ordinary one, or attaching a thumbnail would be the
 * way to paste a 50 MB prompt. Returned apart, so a caller cannot store the
 * base64 by keeping the body it was given.
 */
export async function readMessageBody(req: IncomingMessage): Promise<{ body: any; images: unknown }> {
  const { images, ...body } = await readJsonBody(req, IMAGE_BODY);
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY) throw new HttpError(413, tooLargeMessage(MAX_BODY));
  return { body, images };
}

export function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * An InputError with the status first, kept because every route already reads
 * that way. Anything thrown as either lands on its own status; see errors.ts.
 */
export class HttpError extends InputError {
  constructor(status: number, message: string) {
    super(message, status);
  }
}

/** Try to dispatch; returns false if no route matched. */
export async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const segs = url.pathname.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== req.method || r.segments.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    let badEscape = false;
    for (let i = 0; i < segs.length; i++) {
      const pat = r.segments[i];
      if (pat.startsWith(':')) {
        /*
         * decodeURIComponent throws URIError on a malformed escape, and this
         * runs OUTSIDE the try/catch that wraps the handler below - so
         * "/api/sessions/%zz" threw straight past dispatch, became an unhandled
         * rejection, and the request hung with no response ever written.
         *
         * The answer is written here rather than thrown, because a throw from
         * this position escapes dispatch just as the URIError did and reproduces
         * the same hang. (First version of this fix did exactly that.)
         */
        try {
          params[pat.slice(1)] = decodeURIComponent(segs[i]);
        } catch {
          badEscape = true;
          break;
        }
      } else if (pat !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (badEscape) {
      sendJson(res, 400, { error: 'malformed percent-encoding in the URL' });
      return true;
    }
    if (!ok) continue;
    try {
      await r.handler(req, res, params, url.searchParams);
    } catch (err: any) {
      // InputError covers HttpError too. Anything else really is our fault and
      // stays a 500 - mapping unknown throws to 400 would hide real bugs.
      const status = err instanceof InputError ? err.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: err?.message ?? 'internal error' });
      else res.end();
    }
    return true;
  }
  return false;
}
