import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
const { publishBundleHash } = require('../../scripts/bundle-hash.cjs');

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'k3n-bundle-'));
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'index.html'), '<p>');
  writeFileSync(path.join(dir, 'assets', 'b.js'), 'b'); writeFileSync(path.join(dir, 'assets', 'A.js'), 'a');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('publishes a sha256sum list of every file, and the SHA-256 of that list', () => {
  const list = `${sha('a')}  assets/A.js\n${sha('b')}  assets/b.js\n${sha('<p>')}  index.html\n`;
  const result = publishBundleHash(dir, 'a1b2c3d4e5f6');
  expect(result).toEqual({ version: 1, buildId: 'a1b2c3d4e5f6', sha256: sha(list) });
  expect(readFileSync(path.join(dir, 'bundle-files.sha256'), 'utf8')).toBe(list);
  expect(JSON.parse(readFileSync(path.join(dir, 'bundle-hash.json'), 'utf8'))).toEqual(result);
});
it('gives the same answer when run again, ignores .DS_Store, and changes with any byte, name or extra file', () => {
  const first = publishBundleHash(dir, 'x').sha256;
  writeFileSync(path.join(dir, '.DS_Store'), 'finder');
  expect(publishBundleHash(dir, 'x').sha256).toBe(first);
  writeFileSync(path.join(dir, 'assets', 'extra.js'), '');
  const second = publishBundleHash(dir, 'x').sha256; expect(second).not.toBe(first);
  writeFileSync(path.join(dir, 'index.html'), '<q>');
  expect(publishBundleHash(dir, 'x').sha256).not.toBe(second);
});
