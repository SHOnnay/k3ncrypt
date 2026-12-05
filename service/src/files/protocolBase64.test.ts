import { randomBytes } from 'crypto';
import { b64, unb64 } from './protocol';

// The implementation shipped before K3-208 (browser-safe, slow on a small server CPU). The fast path must be identical.
const legacyB64 = (value: Uint8Array): string => { let s = ''; for (const n of value) s += String.fromCharCode(n); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const legacyUnb64 = (s: string, max: number): Uint8Array => {
    if (typeof s !== 'string' || s.length > Math.ceil(max * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Invalid file object.');
    const value = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
    if (value.length > max || legacyB64(value) !== s) throw new Error('Invalid file object.'); return value;
};
const outcome = (f: () => Uint8Array): string => { try { return 'ok:' + Buffer.from(f()).toString('hex'); } catch { return 'rejected'; } };

describe('file base64 (K3-208): identical to the legacy encoding, fast on the relay', () => {
    test('encode matches for every length 0..300 and a full chunk, including sub-array views', () => {
        for (let n = 0; n <= 300; n++) { const v = randomBytes(n); expect(b64(v)).toBe(legacyB64(v)); }
        const big = randomBytes(262160); expect(b64(big)).toBe(legacyB64(big));
        const backing = randomBytes(64); const view = new Uint8Array(backing.buffer, backing.byteOffset + 5, 20); expect(b64(view)).toBe(legacyB64(view));
    });
    test('decode accepts and rejects exactly what the legacy decoder does', () => {
        const cases: Array<[string, number]> = [['', 4], ['A', 4], ['AA', 4], ['AB', 4], ['AAA', 4], ['AAB', 4], ['AAAA', 4], ['AAAA', 2], ['AA==', 4], ['A+/A', 4], ['A-_A', 4], ['AA A', 4], ['AAAAAAAA', 5], ['AAAAAAA', 5], ['////', 3], ['____', 3], ['Zm9v', 3], ['Zm9', 3], ['Zm8', 3], ['Zg', 1], ['Zh', 1]];
        for (let n = 0; n <= 40; n++) { const s = legacyB64(randomBytes(n)); cases.push([s, n], [s, Math.max(0, n - 1)], [s + 'A', n + 1], [s.slice(0, -1), n]); }
        for (const [s, max] of cases) expect([s, max, outcome(() => unb64(s, max))]).toEqual([s, max, outcome(() => legacyUnb64(s, max))]);
        const big = legacyB64(randomBytes(262160)); expect(outcome(() => unb64(big, 262160))).toBe(outcome(() => legacyUnb64(big, 262160)));
        expect(() => unb64(big, 262159)).toThrow('Invalid file object.');
        expect(() => unb64(5 as unknown as string, 4)).toThrow('Invalid file object.');
    });
    test('a 256 KiB chunk encodes and decodes in a few milliseconds (was ~25 ms at full CPU, ~1.1 s at 0.1 CPU)', () => {
        const chunk = randomBytes(262160); const start = performance.now();
        for (let i = 0; i < 10; i++) unb64(b64(chunk), 262160);
        expect((performance.now() - start) / 10).toBeLessThan(5);
    });
});
