import { sealedCacheBytes } from './fileDisk';

const MiB = 1024 * 1024;
it('asks for the same 12 MiB as before up to 8 MiB files, and enough for the sealed text of a larger one', () => {
  for (const size of [1, MiB, 8 * MiB]) expect(sealedCacheBytes(size)).toBe(12 * MiB);
  // Each chunk is cached as base64url JSON, a third more than its bytes.
  expect(sealedCacheBytes(25 * MiB)).toBeGreaterThan(25 * MiB * 4 / 3 + 100 * 200);
});
