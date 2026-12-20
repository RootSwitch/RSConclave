# PDF.js

The one piece of this app that was not written for it. It draws the pages of a
PDF you attach as images, inside your browser. It is loaded the first time you
attach a PDF and never before, so without one none of this code runs.

| | |
|---|---|
| What | Mozilla's PDF.js, the PDF viewer inside Firefox |
| Version | `pdfjs-dist` 6.5.438, from the npm registry |
| Package hash | `sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==` |
| License | Apache 2.0 (`LICENSE`); the two decoders carry their own, beside them |

The files are copied out of the package unchanged:

| File | From | For |
|---|---|---|
| `pdf.min.mjs` | `legacy/build/` | drawing a page |
| `pdf.worker.min.mjs` | `legacy/build/` | reading the file, in a background thread |
| `jbig2.wasm` | `wasm/` | black and white scans |
| `openjpeg.wasm` | `wasm/` | JPEG 2000 images |

`legacy` is Mozilla's name for the build that also runs in browsers a year or
two old.

Left out on purpose: the part that runs scripts found inside a PDF, the viewer,
and the tables for Chinese, Japanese, and Korean fonts that a file refers to
without containing.

`SHA256SUMS` lists every file here, and `npm test` checks them against it. To
check them against Mozilla's own instead, download the package, compare its hash
with the one above, and compare the files.

To update: take the same files from a newer package, change the version and the
hash above, run `sha256sum *.mjs *.wasm LICENSE* > SHA256SUMS` in this folder,
and attach a PDF.
