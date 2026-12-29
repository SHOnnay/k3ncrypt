/**
 * K3-703 (free part): publishes the SHA-256 of the built web bundle next to it.
 *   bundle-files.sha256   every file, in sha256sum format, sorted by path (check with: shasum -a 256 -c bundle-files.sha256)
 *   bundle-hash.json      { version, buildId, sha256 }, where sha256 is the SHA-256 of bundle-files.sha256
 * Runs at the end of the client build. See docs/BUNDLE_HASH.md for what it proves and what it does not.
 */
const { createHash } = require('node:crypto');
const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { resolveBuildId } = require('./build-id.cjs');

const LIST = 'bundle-files.sha256';
const SUMMARY = 'bundle-hash.json';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const files = (directory, prefix = '') => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const name = `${prefix}${entry.name}`;
  if (entry.isDirectory()) return files(path.join(directory, entry.name), `${name}/`);
  return entry.name === '.DS_Store' || name === LIST || name === SUMMARY ? [] : [name];
});

const publishBundleHash = (directory, buildId) => {
  // Sorted by bytes, so the order never depends on the machine's language.
  const names = files(directory).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const list = names.map((name) => `${sha256(readFileSync(path.join(directory, name)))}  ${name}\n`).join('');
  const summary = { version: 1, buildId, sha256: sha256(list) };
  writeFileSync(path.join(directory, LIST), list);
  writeFileSync(path.join(directory, SUMMARY), `${JSON.stringify(summary)}\n`);
  return summary;
};

module.exports = { publishBundleHash };

if (require.main === module) {
  const summary = publishBundleHash(path.resolve(__dirname, '../client/dist'), resolveBuildId());
  console.log(`bundle sha256: ${summary.sha256} (build ${summary.buildId})`);
}
