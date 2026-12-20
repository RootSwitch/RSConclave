// Attaching images to a message: paste, drop or pick, shrink, preview.
// Used by the chat and council views. What a transcript shows is at the end.
// A PDF is attached as images of its pages; pdf.js is what draws those.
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
/*
 * A close-up is a little over half of the image each way, so the four of them
 * overlap by an eighth and a label on the middle line is whole in one of them.
 */
const CLOSE_UP = 0.5625;

/** The browser's copy of imageTokens in server/tokens.ts, which says where the numbers come from. */
function imageTokens(image) {
  return Math.min(2100, Math.ceil(image.width / 32) * Math.ceil(image.height / 32));
}

function imagesTokens(images) {
  return (images ?? []).flatMap((image) => [image, ...closeUpsOf(image)]).reduce((n, image) => n + imageTokens(image), 0);
}

/** The close-ups that go along with an attached image: none unless they were asked for. */
const closeUpsOf = (image) => (image.closeUps && image.parts) || [];

/** true, false, or null when the server does not say. The same rule as canSee in server/images.ts. */
function modelCanSee(endpointId, model) {
  const info = App.modelInfo(endpointId, profileFor(endpointId, model)?.model ?? model);
  return info?.capabilities?.length ? info.capabilities.includes('vision') : null;
}

/**
 * A picture file, or one page of a PDF, as something to draw from. Both have a
 * size in units of their own, the largest scale worth drawing at, and a way to
 * draw any part of themselves, so a whole image and a close-up are made alike.
 */
async function openPicture(file, page) {
  if (page) return openPdfPage(file, page);
  let bitmap;
  try {
    // Draws a photo the way up its orientation tag says, which matters because
    // the tag is one of the things that does not survive.
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name || 'image.png'} is not an image this browser can read`);
  }
  return {
    width: bitmap.width,
    height: bitmap.height,
    maxScale: 1, // past this there is nothing more to see, only more to send
    draw(canvas, area) {
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, area.x, area.y, area.width, area.height, 0, 0, canvas.width, canvas.height);
    },
    close: () => bitmap.close(),
  };
}

/**
 * Draw part of a picture as it gets sent: at most 4 million pixels, PNG or JPEG.
 *
 * Everything is redrawn, including an image already small enough. Redrawing
 * keeps the picture and nothing else, so the GPS position, the camera and the
 * date that a phone writes into a photo are gone before it leaves the page.
 */
async function drawArea(picture, area, { jpeg }) {
  const scale = Math.min(picture.maxScale,
    Math.sqrt(IMAGE_MAX_PIXELS / (area.width * area.height)),
    IMAGE_MAX_SIDE / Math.max(area.width, area.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(area.width * scale));
  canvas.height = Math.max(1, Math.floor(area.height * scale));
  // Transparent parts would otherwise reach the model as black, and black text
  // on a transparent background as nothing at all.
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await picture.draw(canvas, area, scale);

  const encode = (type) => new Promise((resolve) => canvas.toBlob(resolve, type, 0.9));
  let blob = jpeg ? null : await encode('image/png');
  if (!blob || blob.size > IMAGE_PNG_LIMIT) blob = await encode('image/jpeg');
  if (!blob) throw new Error('This browser could not convert the image');
  return { width: canvas.width, height: canvas.height, url: await dataUrl(blob) };
}

const isJpeg = (file) => ({ jpeg: file.type === 'image/jpeg' });

let attachedCount = 0;

/** Turn a file, or page `page.number` of a PDF, into an attachment. */
async function prepareImage(file, page) {
  const picture = await openPicture(file, page?.number);
  try {
    const { width, height } = picture;
    const drawn = await drawArea(picture, { x: 0, y: 0, width, height }, isJpeg(file));
    return attachment(file, {
      name: page?.name ?? (file.name || 'image.png'),
      ...drawn,
      page: page?.number,
      about: !page && width !== drawn.width ? `Shrunk from ${width} x ${height}. ` : '',
    });
  } finally {
    picture.close();
  }
}

/** `file` is kept because a close-up is cut from that, not from the shrunk copy. */
function attachment(file, facts) {
  return { key: ++attachedCount, file, label: '', closeUps: false, parts: null, about: '', ...facts };
}

/*
 * The same image again as four overlapping quarters. A vision model shrinks
 * whatever it is given to a size of its own, and on a dense diagram that can
 * take the small print past reading: Gemma 4 12B got 0 of 48 addresses, ports
 * and VLANs off a 17 x 11 inch page, invented ones in their place, and got 47
 * right with these beside it. In the order of IMAGE_PARTS in server/images.ts.
 */
async function cutCloseUps(image) {
  if (image.parts) return;
  const picture = await openPicture(image.file, image.page);
  try {
    // Whole pixels, or every one of them is blended with its neighbor.
    const width = Math.round(picture.width * CLOSE_UP);
    const height = Math.round(picture.height * CLOSE_UP);
    const right = picture.width - width;
    const bottom = picture.height - height;
    const parts = [];
    for (const [x, y] of [[0, 0], [right, 0], [0, bottom], [right, bottom]]) {
      parts.push(await drawArea(picture, { x, y, width, height }, isJpeg(image.file)));
    }
    image.parts = parts;
  } finally {
    picture.close();
  }
}

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** What a message carries to the server: a name, a label, and base64 with no data: prefix. */
function imagePayload(images) {
  if (!images?.length) return undefined;
  const base64 = ({ url }) => url.slice(url.indexOf(',') + 1);
  return images.map((image) => ({
    name: image.name,
    data: base64(image),
    ...(image.label.trim() ? { label: image.label.trim() } : {}),
    ...(closeUpsOf(image).length ? { parts: image.parts.map(base64) } : {}),
  }));
}

/* ---------- attachments waiting to be sent ---------- */

/**
 * One message's attachments. Outlives the controls that show it, because the
 * compose bar is rebuilt on every state event (see keepDraft in app.js).
 */
function newAttachments() {
  return { images: [], error: '', pending: 0, working: 0, ready: Promise.resolve(), render: null };
}

/**
 * Do something to a message's images, after whatever is already being done.
 * One at a time, so they keep their order and eight photos are not all unpacked
 * in memory at once. `ready` is what takeImages waits for before sending.
 */
function workOnImages(state, work) {
  state.working++;
  state.ready = state.ready.then(work).catch((err) => { state.error = err.message; }).then(() => {
    state.working--;
    state.render?.();
  });
  state.render?.();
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
  const waiting = state.working > 0;
  await state.ready;
  if (waiting && state.error) throw new Error(state.error);
  const images = state.images;
  for (const image of images) clearDraft(labelDraft(image)); // the label itself is in the image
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
  for (const file of incoming) {
    workOnImages(state, async () => {
      try {
        // Every file was counted as one image when it arrived, this one too.
        const pages = isPdf(file) ? await choosePdfPages(file, MAX_IMAGES - state.images.length - state.pending + 1) : [undefined];
        for (const page of pages) {
          state.images.push(await prepareImage(file, page));
          state.render?.();
        }
      } finally {
        state.pending--;
      }
    });
  }
  state.render?.();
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
    type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp,application/pdf', multiple: '', style: 'display:none',
  });
  input.onchange = () => {
    addImages(state, input.files);
    input.value = ''; // so picking the same file again still fires
  };
  const button = el('button', {
    title: 'Add images to this message, or pages of a PDF, which become images here in your browser. '
      + 'You can also paste into the box or drop a file anywhere on the page. Nothing is stored until you send.',
    onclick: () => input.click(),
  }, 'Attach image or PDF');
  const strip = el('div', { class: 'image-strip' });
  const control = { state, strip };

  state.refuse = refuse;
  state.render = () => {
    const tiles = state.images.map((image) => imageTile(state, image));
    if (state.working) tiles.push(el('span', { class: 'muted' }, 'reading…'));
    if (state.error) tiles.push(el('span', { class: 'error-text' }, state.error));
    // Every tile is made anew, so the one you were in is found again by name.
    const focused = strip.contains(document.activeElement) ? document.activeElement.dataset.control : null;
    strip.replaceChildren(...tiles);
    strip.classList.toggle('hidden', !tiles.length);
    if (focused) strip.querySelector(`[data-control="${focused}"]`)?.focus();
    onChange?.();
  };

  textarea?.addEventListener('paste', (ev) => {
    const files = [...(ev.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/') || isPdf(f));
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

const labelDraft = (image) => `image-label:${image.key}`;

/** One image waiting to be sent: what it is, what it costs, and what to say about it. */
function imageTile(state, image) {
  const control = (what) => ({ control: `${image.key}-${what}` });
  const label = el('input', {
    class: 'image-label', placeholder: 'Label, e.g. Before', maxlength: 60, value: image.label, dataset: control('label'),
    'aria-label': `Label for ${image.name}`,
    title: 'Sent to the model with the image, so your message can say "the Before diagram". The file name is never sent.',
  });
  label.addEventListener('input', () => { image.label = label.value; });
  keepDraft(labelDraft(image), label);

  const closeUps = el('input', { type: 'checkbox', dataset: control('closeups') });
  closeUps.checked = image.closeUps;
  closeUps.onchange = () => {
    image.closeUps = closeUps.checked;
    state.error = '';
    if (!closeUps.checked || image.parts) { state.render(); return; }
    workOnImages(state, () => cutCloseUps(image).catch((err) => { image.closeUps = false; throw err; }));
  };

  return el('div', { class: 'image-tile' },
    el('img', { src: image.url, alt: image.name }),
    el('div', { class: 'image-facts' },
      el('span', { class: 'image-name', title: image.name }, image.name),
      el('span', {
        class: 'muted',
        title: `${image.about}The cost is an estimate: each model has its own rule, and most charge less.`,
      }, `${image.width} x ${image.height}, up to ${fmtK(imagesTokens([image]))} tokens`),
      el('div', { class: 'image-options' }, label,
        el('label', {
          title: 'Also send four overlapping close-ups of this image. Models shrink what they are shown, and one that '
            + 'cannot read the small print on a dense diagram may make it up instead of saying so. Costs up to five times the tokens.',
        }, closeUps, 'close-ups'))),
    el('button', {
      class: 'mini', title: 'Remove this image', 'aria-label': `Remove ${image.name}`,
      onclick: () => {
        state.images = state.images.filter((x) => x !== image);
        state.error = ''; // "at most 8" is no longer true, and the rest is old news
        clearDraft(labelDraft(image));
        state.render();
      },
    }, '✕'));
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
  const hasCloseUps = (image) => Boolean(entry.images[entry.images.indexOf(image) + 1]?.part);
  return el('div', { class: 'entry-images' }, ...entry.images.filter((image) => !image.part).map((image) => {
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
    if (!image.label && !hasCloseUps(image)) return link;
    return el('figure', {}, link, el('figcaption', {
      title: 'What the model was told about this image'
        + (hasCloseUps(image) ? ', which it was also shown as four overlapping close-ups' : ''),
    }, [image.label, hasCloseUps(image) ? 'with close-ups' : ''].filter(Boolean).join(' · ')));
  }));
}

/**
 * A stored message's images as new attachments, for cloning: the new session
 * gets its own copies and does not depend on the old one being kept.
 */
async function imagesFromEntry(sessionId, entry) {
  const out = [];
  let whole = null;
  for (const image of entry?.images ?? []) {
    const res = await fetch(imageUrl(sessionId, image)).catch(() => null);
    if (!image.part) whole = null;
    if (!res?.ok) continue;
    // Taken as it is. It was shrunk and redrawn on its way in, and redrawing a
    // JPEG for every clone of a clone wears it down.
    const { name, width, height, label = '' } = image;
    const blob = await res.blob();
    const url = await dataUrl(blob);
    if (image.part) {
      whole?.parts.push({ width, height, url });
    } else {
      whole = attachment(new File([blob], name, { type: blob.type }), { name, label, width, height, url, parts: [] });
      out.push(whole);
    }
  }
  // All four or none. With none, ticking the box cuts them again from the copy.
  for (const image of out) {
    image.closeUps = image.parts.length === 4;
    if (!image.closeUps) image.parts = null;
  }
  return out;
}
