// Images attached to a message: what is accepted, and what models are told.
// Storage is store.ts, the wire formats are providers.ts, and the shrinking
// happens in the browser (public/images.js) before anything is sent here.
import { InputError } from './errors.ts';
import type { ImageRef, NewImage } from './types.ts';

/*
 * Per message. A model is shown every image in the conversation again on every
 * turn, so the count matters more than the size of any one: eight screenshots
 * can be 16,000 tokens each time.
 */
export const MAX_IMAGES = 8;
/** One decoded image. The browser aims for 3 MB or less. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** A side, in pixels. The browser never sends more than this either. */
export const MAX_IMAGE_SIDE = 4096;

/**
 * What an image really is, read from its own bytes.
 *
 * The type and size a client states are not used for anything: the type
 * decides what this server later serves the file as, and the dimensions decide
 * what the context meter charges for it. PNG and JPEG only, because those are
 * the two every model server decodes, and the browser converts everything else
 * to one of them.
 */
export function sniffImage(b: Buffer): { type: ImageRef['type']; width: number; height: number } | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a
    && b.toString('latin1', 12, 16) === 'IHDR') {
    return { type: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // A JPEG states its size in its start-of-frame segment, which can sit
    // behind any number of others. Each carries its own length, so walk them.
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1];
      if (marker === 0xff) { at++; continue; } // fill byte
      // SOF0 to SOF15, except the three codes in that range that are not frames.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { type: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      }
      const length = b.readUInt16BE(at + 2);
      if (length < 2) return null;
      at += 2 + length;
    }
  }
  return null;
}

/** A file name fit to show and to export: no path, no control characters. */
function cleanName(raw: unknown): string {
  const name = String(raw ?? '').replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name.slice(0, 120) || 'image';
}

/** Validate the `images` of a request: [{ name, data }], data being base64. */
export function parseImages(raw: unknown): NewImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InputError('images must be a list');
  if (raw.length > MAX_IMAGES) throw new InputError(`at most ${MAX_IMAGES} images can go with one message`);
  return raw.map((item: any) => parseImage(item?.name, item?.data));
}

export function parseImage(rawName: unknown, data: unknown): NewImage {
  const name = cleanName(rawName);
  if (typeof data !== 'string') throw new InputError(`${name} arrived without its data`);
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new InputError(`${name} is too large: the limit is ${MAX_IMAGE_BYTES / (1024 * 1024)} MB an image`, 413);
  }
  const what = sniffImage(bytes);
  if (!what) throw new InputError(`${name} is not a PNG or JPEG image`);
  if (!what.width || !what.height || what.width > MAX_IMAGE_SIDE || what.height > MAX_IMAGE_SIDE) {
    throw new InputError(`${name} is ${what.width} x ${what.height}: the limit is ${MAX_IMAGE_SIDE} pixels a side`);
  }
  return { name, data: bytes, ...what };
}

/*
 * What a model that reads only the TEXT of a conversation is told - a
 * consolidator, a judge, a summarizer. Without it the transcript has people
 * discussing something that is nowhere in it, and the model explains that away.
 *
 * The file name is left out on purpose. It is yours rather than part of the
 * picture ("payslip march.jpg"), nobody typed it into the prompt, and
 * nothing on screen would suggest a model had been sent it.
 */
export function imageNote(images: ImageRef[] | undefined, suffix = ''): string {
  if (!images?.length) return '';
  return `(${images.length === 1 ? '1 image was' : `${images.length} images were`} attached here${suffix})`;
}

/** Text with that note under it, or the text alone when nothing was attached. */
export function withImageNote(text: string, images: ImageRef[] | undefined, suffix = ''): string {
  const note = imageNote(images, suffix);
  return note ? `${text}\n\n${note}` : text;
}

/** Can this model see? null when its server does not say, which is not a no. */
export function canSee(info: { capabilities?: string[] } | null | undefined): boolean | null {
  // Older Ollama versions report no capabilities at all, so an empty list
  // means "not stated" and the server itself is left to refuse.
  if (!info?.capabilities?.length) return null;
  return info.capabilities.includes('vision');
}
