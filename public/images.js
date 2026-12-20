// Attaching images to a message: paste, drop or pick, shrink, preview.
// Used by the chat and council views. What a transcript shows is at the end.
'use strict';

/*
 * An attached image lives in this page until the message is sent. The server
 * is told about it then and not before, so one you take back out was never
 * written anywhere. It is also why the bytes travel with the message rather
 * than through an upload of their own: there is nothing to clean up after a
 * message that was never sent.
 */

const MAX_IMAGES = 8; // per message; the server has the same limit in server/images.ts
/*
 * 4 million pixels, whatever the shape, and 4096 on a side. Vision models
 * shrink what they are given to about 2 million pixels or less, so a phone
 * photo at 12 million is mostly upload time. Counted by area rather than by
 * the longer side, so a 4K screenshot keeps text a few pixels tall readable.
 */
const IMAGE_MAX_PIXELS = 2048 * 2048;
const IMAGE_MAX_SIDE = 4096;
// A screenshot is sharper as a PNG and usually smaller too. A photo saved as
// one can be 8 MB, which is when JPEG takes over.
const IMAGE_PNG_LIMIT = 3 * 1024 * 1024;

/** The browser's copy of imageTokens in server/tokens.ts, which says where the numbers come from. */
function imageTokens(image) {
  return Math.min(2100, Math.ceil(image.width / 32) * Math.ceil(image.height / 32));
}

function imagesTokens(images) {
  return (images ?? []).reduce((n, image) => n + imageTokens(image), 0);
}

/** true, false, or null when the server does not say. The same rule as canSee in server/images.ts. */
function modelCanSee(endpointId, model) {
  const info = App.modelInfo(endpointId, profileFor(endpointId, model)?.model ?? model);
  return info?.capabilities?.length ? info.capabilities.includes('vision') : null;
}

/**
 * Turn a file into what gets sent: at most 4 million pixels, PNG or JPEG.
 *
 * Every image is redrawn, including one already small enough. Redrawing keeps
 * the picture and nothing else, so the GPS position, the camera and the date
 * that a phone writes into a photo are gone before it leaves the page.
 */
async function prepareImage(file) {
  const name = file.name || 'image.png';
  let bitmap;
  try {
    // Draws a photo the way up its orientation tag says, which matters because
    // the tag is one of the things that does not survive.
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${name} is not an image this browser can read`);
  }
  const scale = Math.min(1,
    Math.sqrt(IMAGE_MAX_PIXELS / (bitmap.width * bitmap.height)),
    IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(bitmap.width * scale));
  canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  // Transparent parts would otherwise reach the model as black, and black text
  // on a transparent background as nothing at all.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const original = { width: bitmap.width, height: bitmap.height };
  bitmap.close();

  const encode = (type) => new Promise((resolve) => canvas.toBlob(resolve, type, 0.9));
  let blob = file.type === 'image/jpeg' ? null : await encode('image/png');
  if (!blob || blob.size > IMAGE_PNG_LIMIT) blob = await encode('image/jpeg');
  if (!blob) throw new Error(`${name} could not be converted`);
  return { name, width: canvas.width, height: canvas.height, url: await dataUrl(blob), original };
}

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** What a message carries to the server: a name, and base64 with no data: prefix. */
function imagePayload(images) {
  if (!images?.length) return undefined;
  return images.map((image) => ({ name: image.name, data: image.url.slice(image.url.indexOf(',') + 1) }));
}

/* ---------- attachments waiting to be sent ---------- */

/**
 * One message's attachments. Outlives the controls that show it, because the
 * compose bar is rebuilt on every state event (see keepDraft in app.js).
 */
function newAttachments() {
  return { images: [], error: '', pending: 0, ready: Promise.resolve(), render: null };
}

// Keyed like the text drafts, and for the same reason: a picture waiting in
// one chat must not turn up in the next one you open.
const attachmentDrafts = new Map();

function attachmentsFor(key) {
  let state = attachmentDrafts.get(key);
  if (!state) {
    state = newAttachments();
    attachmentDrafts.set(key, state);
    // Images are far bigger than text, so fewer unsent drafts are kept.
    while (attachmentDrafts.size > 8) attachmentDrafts.delete(attachmentDrafts.keys().next().value);
  }
  return state;
}

/**
 * Take the images out to send them, waiting for any still being shrunk. Enter
 * straight after a paste would otherwise send the words without the picture -
 * and if that picture then turns out to be unreadable, nothing is sent.
 * Keep what this returns: a send that fails puts it back with restoreImages.
 */
async function takeImages(state) {
  const waiting = state.pending > 0;
  await state.ready;
  if (waiting && state.error) throw new Error(state.error);
  const images = state.images;
  state.images = [];
  state.error = '';
  state.render?.();
  return images;
}

function restoreImages(state, images) {
  state.images = [...images, ...state.images].slice(0, MAX_IMAGES);
  state.render?.();
}

function addImages(state, files) {
  const incoming = [...files];
  if (!incoming.length) return;
  state.error = '';
  const refusal = state.refuse?.();
  if (refusal) { state.error = refusal; state.render?.(); return; }
  const room = MAX_IMAGES - state.images.length - state.pending;
  if (incoming.length > room) {
    state.error = `At most ${MAX_IMAGES} images can go with one message.`;
    incoming.length = Math.max(0, room);
  }
  state.pending += incoming.length;
  state.render?.();
  // One after another, so they keep their order and eight photos are not all
  // unpacked in memory at once.
  state.ready = incoming.reduce((before, file) => before.then(async () => {
    try {
      state.images.push(await prepareImage(file));
    } catch (err) {
      state.error = err.message;
    }
    state.pending--;
    state.render?.();
  }), state.ready);
}

/* Controls now on screen, so a drop anywhere on the page finds its message. */
const imageControls = new Set();

/**
 * The controls for one message: a button, and a strip of what is attached.
 *
 * `textarea` is where a paste counts. `refuse` returns a reason to turn an
 * image away at once, for a chat whose model is already decided and cannot
 * see. `onChange` fires whenever the set changes, for the size estimates.
 */
function imageAttach(state, { textarea, refuse, onChange } = {}) {
  const input = el('input', {
    // Named one by one rather than image/*, which is also what makes a phone
    // hand over a JPEG instead of a HEIC that no browser but its own can open.
    type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp', multiple: '', style: 'display:none',
  });
  input.onchange = () => {
    addImages(state, input.files);
    input.value = ''; // so picking the same file again still fires
  };
  const button = el('button', {
    title: 'Add images to this message. You can also paste one into the box or drop it anywhere on the page. '
      + 'Nothing is stored until you send.',
    onclick: () => input.click(),
  }, 'Attach image');
  const strip = el('div', { class: 'image-strip' });
  const control = { state, strip };

  state.refuse = refuse;
  state.render = () => {
    const tiles = state.images.map((image) => {
      const shrunk = image.original.width !== image.width;
      return el('div', { class: 'image-tile' },
        el('img', { src: image.url, alt: image.name }),
        el('div', { class: 'image-facts' },
          el('span', { class: 'image-name', title: image.name }, image.name),
          el('span', {
            class: 'muted',
            title: (shrunk ? `Shrunk from ${image.original.width} x ${image.original.height}. ` : '')
              + 'The cost is an estimate: each model has its own rule, and most charge less.',
          }, `${image.width} x ${image.height}, up to ${fmtK(imageTokens(image))} tokens`)),
        el('button', {
          class: 'mini', title: 'Remove this image', 'aria-label': `Remove ${image.name}`,
          onclick: () => {
            state.images = state.images.filter((x) => x !== image);
            state.error = ''; // "at most 8" is no longer true, and the rest is old news
            state.render();
          },
        }, '✕'));
    });
    if (state.pending) tiles.push(el('span', { class: 'muted' }, 'reading…'));
    if (state.error) tiles.push(el('span', { class: 'error-text' }, state.error));
    strip.replaceChildren(...tiles);
    strip.classList.toggle('hidden', !tiles.length);
    onChange?.();
  };

  textarea?.addEventListener('paste', (ev) => {
    const files = [...(ev.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    // Spreadsheets and word processors put a picture of the selection beside
    // its text. The text is what was meant.
    if (ev.clipboardData.getData('text/plain')) return;
    ev.preventDefault();
    addImages(state, files);
  });

  // A rebuilt bar leaves its old controls behind, detached.
  for (const old of imageControls) if (!old.strip.isConnected) imageControls.delete(old);
  imageControls.add(control);
  state.render();
  return { button: el('span', {}, button, input), strip };
}

/*
 * A file dropped anywhere on the page.
 *
 * The whole page rather than a marked box, because the browser's own answer to
 * a near miss is to leave the app and open the file, taking a half-written
 * message with it. Dragged text is left alone.
 */
const draggingFiles = (ev) => [...(ev.dataTransfer?.types ?? [])].includes('Files');
const visibleImageControl = () =>
  [...imageControls].reverse().find((c) => c.strip.isConnected && c.strip.closest('.view:not(.hidden)'));

document.addEventListener('dragover', (ev) => {
  if (!draggingFiles(ev)) return;
  ev.preventDefault();
  const control = visibleImageControl();
  ev.dataTransfer.dropEffect = control ? 'copy' : 'none';
  document.documentElement.classList.toggle('dropping-image', Boolean(control));
});
document.addEventListener('dragleave', (ev) => {
  // Leaving the window, as opposed to crossing from one element to the next.
  if (!ev.relatedTarget) document.documentElement.classList.remove('dropping-image');
});
document.addEventListener('drop', (ev) => {
  document.documentElement.classList.remove('dropping-image');
  if (!draggingFiles(ev)) return;
  ev.preventDefault();
  const control = visibleImageControl();
  if (control) addImages(control.state, ev.dataTransfer.files);
});

/* ---------- images already in a transcript ---------- */

function imageUrl(sessionId, image) {
  return `/api/sessions/${sessionId}/images/${image.id}`;
}

/** The pictures under a message, or null when it has none. Click one for full size. */
function entryImages(sessionId, entry) {
  if (!entry.images?.length) return null;
  return el('div', { class: 'entry-images' }, ...entry.images.map((image) => {
    const link = el('a', {
      href: imageUrl(sessionId, image), target: '_blank', title: `${image.name}, ${image.width} x ${image.height}`,
    });
    // The finished size, known before the picture arrives, so the transcript
    // does not jump as it loads.
    const scale = Math.min(1, 360 / image.width, 240 / image.height);
    const img = el('img', {
      src: imageUrl(sessionId, image), alt: image.name,
      style: `--shown: ${Math.round(image.width * scale)}px; aspect-ratio: ${image.width} / ${image.height}`,
    });
    // A file that has gone must not look like a message that never had one.
    img.addEventListener('error', () => link.replaceWith(
      el('span', { class: 'image-gone' }, `${image.name} is no longer stored`)));
    link.append(img);
    return link;
  }));
}

/**
 * A stored message's images as new attachments, for cloning: the new session
 * gets its own copies and does not depend on the old one being kept.
 */
async function imagesFromEntry(sessionId, entry) {
  const out = [];
  for (const image of entry?.images ?? []) {
    const res = await fetch(imageUrl(sessionId, image)).catch(() => null);
    if (!res?.ok) continue;
    // Taken as it is. It was shrunk and redrawn on its way in, and redrawing a
    // JPEG for every clone of a clone wears it down.
    const { name, width, height } = image;
    out.push({ name, width, height, url: await dataUrl(await res.blob()), original: { width, height } });
  }
  return out;
}
