/**
 * K3-109: one build id for the relay and the web bundle: the first 12 characters of the commit they are built from.
 * Nothing else ever goes in (no date, no machine or branch name).
 *
 * The commit comes from RENDER_GIT_COMMIT (set by Render), from K3NCRYPT_BUILD_COMMIT (a build argument for images, whose
 * context has no .git), or from a clean git checkout. Otherwise, or with changed tracked files, the id is "unknown":
 * the app then says nothing about versions.
 *
 *   node scripts/build-id.cjs                       prints the id
 *   node scripts/build-id.cjs dist/build-id.json    writes it for the relay
 */
const { execFileSync } = require('node:child_process');
const { mkdirSync, realpathSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const UNKNOWN = 'unknown';
const COMMIT = /^[0-9a-f]{40}$/;

const commitFromGit = (root) => {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    // A source copy inside another repository must not take that repository's commit.
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(root)) return undefined;
    if (git('status', '--porcelain', '--untracked-files=no') !== '') return undefined;
    return git('rev-parse', 'HEAD');
  } catch { return undefined; }
};

const resolveBuildId = ({ env = process.env, root = path.resolve(__dirname, '..') } = {}) => {
  const commit = [env.RENDER_GIT_COMMIT, env.K3NCRYPT_BUILD_COMMIT].find((value) => COMMIT.test(value ?? '')) ?? commitFromGit(root);
  return COMMIT.test(commit ?? '') ? commit.slice(0, 12) : UNKNOWN;
};

module.exports = { resolveBuildId };

if (require.main === module) {
  const buildId = resolveBuildId();
  const file = process.argv[2];
  if (file) {
    mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ buildId })}\n`);
  }
  console.log(`build id: ${buildId}`);
}
