import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { readRelayBuildId } from './buildId';
const { resolveBuildId } = require('../../scripts/build-id.cjs');

const commit = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334';
const id = 'a1b2c3d4e5f6';
let root: string;
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'k3n-build-id-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('build id', () => {
  it('is the first 12 characters of the commit given by the host or as a build argument', () => {
    expect(resolveBuildId({ env: { RENDER_GIT_COMMIT: commit }, root })).toBe(id);
    expect(resolveBuildId({ env: { K3NCRYPT_BUILD_COMMIT: commit }, root })).toBe(id);
  });
  it('is unknown without git and without a commit, and never repeats other text from the environment', () => {
    for (const value of [undefined, '', 'main', 'my-laptop 2026-12-29', commit.slice(0, 20), commit.toUpperCase()]) {
      expect(resolveBuildId({ env: { K3NCRYPT_BUILD_COMMIT: value }, root })).toBe('unknown');
    }
  });
  it('comes from a clean git checkout; changed tracked files or a surrounding repository make it unknown', () => {
    git('init', '-q'); writeFileSync(path.join(root, 'a.txt'), 'one'); git('add', '.'); git('commit', '-qm', 'one');
    expect(resolveBuildId({ env: {}, root })).toBe(git('rev-parse', 'HEAD').slice(0, 12));
    writeFileSync(path.join(root, 'untracked.txt'), 'x');
    expect(resolveBuildId({ env: {}, root })).not.toBe('unknown');
    writeFileSync(path.join(root, 'a.txt'), 'two');
    expect(resolveBuildId({ env: {}, root })).toBe('unknown');
    git('checkout', '-q', 'a.txt');
    const inner = mkdtempSync(path.join(root, 'inner-'));
    expect(resolveBuildId({ env: {}, root: inner })).toBe('unknown');
  });
  it('is read by the relay from the file written at build time; anything else is unknown', () => {
    const file = path.join(root, 'build-id.json');
    expect(readRelayBuildId(file)).toBeUndefined();
    for (const bad of ['', '{', 'null', '{"buildId":"unknown"}', '{"buildId":"A1B2C3D4E5F6"}', '{"buildId":7}']) {
      writeFileSync(file, bad); expect(readRelayBuildId(file)).toBeUndefined();
    }
    execFileSync('node', [path.resolve('scripts/build-id.cjs'), file], { env: { PATH: process.env.PATH, RENDER_GIT_COMMIT: commit } });
    expect(readRelayBuildId(file)).toBe(id);
  });
});
