// Images attached to a message: what is accepted, and what models are told.
// Storage is store.ts, the wire formats are providers.ts, and the shrinking
// happens in the browser (public/images.js) before anything is sent here.
import { InputError } from './errors.ts';
import type { ImagePart, ImageRef, NewImage } from './types.ts';

/*
 * Per message. A model is shown every image in the conversation again on every
 * turn, so the count matters more than the size of any one: eight screenshots
 * can be 16,000 tokens each time.
 */
export const MAX_IMAGES = 8;
/**
 * The close-ups an image can bring along, in the order the browser sends them.
 * They are not counted in MAX_IMAGES: they belong to an image that was.
 */
export const IMAGE_PARTS: readonly ImagePart[] = ['top left', 'top right', 'bottom left', 'bottom right'];
/** Long enough for "After, second floor", too short to be a prompt. */
const MAX_LABEL = 60;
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

/** What you called an image, fit to go inside quotes on one line of a prompt. */
export function cleanLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const label = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replaceAll('"', "'").trim().slice(0, MAX_LABEL).trim();
  return label || undefined;
}

export function cleanPart(raw: unknown): ImagePart | undefined {
  return IMAGE_PARTS.find((part) => part === raw);
}

/**
 * Validate the `images` of a request: [{ name, data, label, parts }], data
 * being base64 and parts the same for each of its close-ups, when it has any.
 * What comes back is one flat list, every close-up behind its image.
 */
export function parseImages(raw: unknown): NewImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InputError('images must be a list');
  if (raw.length > MAX_IMAGES) throw new InputError(`at most ${MAX_IMAGES} images can go with one message`);
  return raw.flatMap((item: any) => {
    const label = cleanLabel(item?.label);
    const whole: NewImage = { ...parseImage(item?.name, item?.data), ...(label ? { label } : {}) };
    if (item?.parts === undefined) return [whole];
    if (!Array.isArray(item.parts) || item.parts.length !== IMAGE_PARTS.length) {
      throw new InputError(`the close-ups of ${whole.name} must be a list of ${IMAGE_PARTS.length}`);
    }
    return [whole, ...IMAGE_PARTS.map((part, i): NewImage => ({ ...parseImage(item.name, item.parts[i]), part }))];
  });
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
 * nothing on screen would suggest a model had been sent it. A label is the
 * opposite: typed here, for a model to read. Close-ups are not mentioned, being
 * the same picture again.
 */
export function imageNote(images: ImageRef[] | undefined, suffix = ''): string {
  const wholes = (images ?? []).filter((i) => !i.part);
  if (!wholes.length) return '';
  const labels = wholes.some((i) => i.label)
    ? ` (${wholes.map((i) => (i.label ? `"${i.label}"` : 'no label')).join(', ')})` : '';
  return `(${wholes.length === 1 ? '1 image was' : `${wholes.length} images were`} attached here${labels}${suffix})`;
}

/**
 * What a model that IS shown the images is told about them: which is which.
 *
 * It goes ahead of the message as text. Ollama takes a message's images as a
 * bare list with nowhere to put a word beside each, so all that can connect
 * "Before" with a picture is its place in that list. Empty when there is
 * nothing to tell, so a plain picture is sent with your words and no others.
 */
export function imageLegend(images: ImageRef[] | undefined): string {
  if (!images?.some((i) => i.label || i.part)) return '';
  const lines: string[] = [];
  for (let at = 0; at < images.length; at++) {
    if (!images[at].part) {
      lines.push(`- Image ${at + 1}${images[at].label ? `: "${images[at].label}"` : ''}`);
      continue;
    }
    const first = at;
    while (images[at + 1]?.part) at++;
    lines.push(`- Images ${first + 1} to ${at + 1}: enlarged, overlapping parts of image ${first}, for reading small text `
      + `(${images.slice(first, at + 1).map((i) => i.part).join(', ')})`);
  }
  return `Attached images, in order:\n${lines.join('\n')}`;
}

/** A message as it is sent: the legend, when there is one, then the words. */
export function withImageLegend(text: string, images: ImageRef[] | undefined): string {
  const legend = imageLegend(images);
  return legend ? `${legend}\n\n${text}` : text;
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
