// Pages of a PDF as pictures, for images.js: open one, pick pages, draw them.
// The drawing is Mozilla's PDF.js, in vendor/pdfjs. It is fetched from this
// app's own server the first time a PDF is attached, and never before.
'use strict';

const PDFJS = '/vendor/pdfjs/';
let pdfjsLibrary = null;

function loadPdfjs() {
  pdfjsLibrary ??= import(`${PDFJS}pdf.min.mjs`).then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = `${PDFJS}pdf.worker.min.mjs`;
    return lib;
  }).catch(() => {
    pdfjsLibrary = null; // so the next attempt is one
    throw new Error('The part of this app that reads PDFs did not load. Reload the page and try again.');
  });
  return pdfjsLibrary;
}

const isPdf = (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name ?? '');

/*
 * The last PDF opened, kept open. Picking pages, drawing them and cutting a
 * close-up later all need it, and opening a big one is the slow part. One and
 * not more, because each holds the whole file and a background thread.
 */
let openedPdf = null;

async function openPdf(file) {
  if (openedPdf?.file === file) return openedPdf.pdf;
  const lib = await loadPdfjs();
  let data;
  try {
    data = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new Error(`${file.name} can no longer be read. Was it moved or changed after you attached it?`);
  }
  let pdf;
  try {
    // Errors only. Its warnings are about files that are slightly off and drawn
    // anyway, and the page you see is the page that is sent.
    pdf = await lib.getDocument({ data, wasmUrl: PDFJS, verbosity: lib.VerbosityLevel.ERRORS }).promise;
  } catch (err) {
    throw new Error(err?.name === 'PasswordException'
      ? `${file.name} needs a password. Attach a copy without one, or a screenshot of the page.`
      : `${file.name} is not a PDF this app can read`);
  }
  openedPdf?.pdf.loadingTask.destroy().catch(() => {});
  openedPdf = { file, pdf };
  return pdf;
}

/**
 * One page as something to draw from; see openPicture in images.js. Its size is
 * in points and it has no largest scale: a page is mostly lines and text, which
 * are drawn rather than enlarged, so a close-up of one is sharp at any size.
 */
async function openPdfPage(file, number) {
  const page = await (await openPdf(file)).getPage(number);
  const { width, height } = page.getViewport({ scale: 1 });
  return {
    width,
    height,
    maxScale: Infinity,
    async draw(canvas, area, scale) {
      const viewport = page.getViewport({ scale, offsetX: -area.x * scale, offsetY: -area.y * scale });
      await page.render({ canvas, viewport }).promise;
    },
    close: () => page.cleanup(),
  };
}

/**
 * Which pages to attach, each with a name and in page order: the only page of
 * a one-page file, or whichever are picked. None when the picker is closed.
 */
async function choosePdfPages(file, room) {
  const pdf = await openPdf(file);
  if (pdf.numPages === 1) return [{ number: 1, name: file.name }];
  return new Promise((resolve) => {
    const picked = new Set();
    const attach = el('button', { class: 'primary', onclick: () => dialog.close('attach') });
    const status = el('span', { class: 'muted' });
    const sync = () => {
      attach.disabled = !picked.size;
      attach.textContent = picked.size > 1 ? `Attach ${picked.size} pages` : 'Attach page';
      status.textContent = picked.size === room ? 'That is as many as fit in this message.' : '';
    };
    const tiles = Array.from({ length: pdf.numPages }, (_, i) => {
      const tile = el('button', {
        class: 'pdf-page', 'aria-pressed': 'false', dataset: { page: i + 1 },
        onclick: () => {
          if (picked.has(i + 1)) picked.delete(i + 1);
          else if (picked.size < room) picked.add(i + 1);
          tile.setAttribute('aria-pressed', String(picked.has(i + 1)));
          sync();
        },
      }, el('span', { class: 'pdf-thumb' }), el('span', {}, `Page ${i + 1}`));
      return tile;
    });
    const grid = el('div', { class: 'pdf-grid' }, ...tiles);
    const dialog = el('dialog', { class: 'pdf-dialog', 'aria-label': `Pages of ${file.name}` },
      el('h3', {}, file.name),
      el('p', { class: 'muted' }, `${pdf.numPages} pages. Pick up to ${room}: each becomes one image, and nothing else in the file is sent.`),
      grid,
      el('div', { class: 'row' }, attach, el('button', { onclick: () => dialog.close() }, 'Cancel'), status));

    // Small pictures of the pages, drawn one at a time and only for those
    // scrolled into view: a manual can have a thousand.
    let drawing = Promise.resolve();
    const seen = new IntersectionObserver((entries) => {
      for (const entry of entries.filter((e) => e.isIntersecting)) {
        seen.unobserve(entry.target);
        drawing = drawing.then(() => (dialog.open ? drawThumb(entry.target) : null)).catch(() => {});
      }
    }, { root: grid, rootMargin: '200px' });
    const drawThumb = async (tile) => {
      const page = await pdf.getPage(Number(tile.dataset.page));
      const size = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: (180 * devicePixelRatio) / Math.max(size.width, size.height) });
      const canvas = el('canvas', { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
      await page.render({ canvas, viewport }).promise;
      tile.firstChild.replaceChildren(canvas);
    };

    dialog.addEventListener('close', () => {
      seen.disconnect();
      dialog.remove();
      resolve(dialog.returnValue !== 'attach' ? [] : [...picked].sort((a, b) => a - b)
        .map((number) => ({ number, name: `${file.name} page ${number}` })));
    });
    document.body.append(dialog);
    sync();
    dialog.showModal();
    for (const tile of tiles) seen.observe(tile);
  });
}
