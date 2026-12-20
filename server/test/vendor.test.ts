// The one library in the repo is somebody else's code, copied in. This is what
// makes "unchanged" checkable: every file against the list written when it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'vendor', 'pdfjs');

test('PDF.js is the files it was copied from, and only those', () => {
  const listed = new Map(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/)
    .map((line) => line.split(/\s+/)).map(([hash, name]) => [name, hash]));
  const present = fs.readdirSync(dir).filter((f) => f !== 'SHA256SUMS' && f !== 'README.md');
  assert.deepEqual(present.sort(), [...listed.keys()].sort());
  for (const name of present) {
    const hash = createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex');
    assert.equal(hash, listed.get(name), `${name} has changed`);
  }
});
