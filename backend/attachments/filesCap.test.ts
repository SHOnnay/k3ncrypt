import { GlobalFileCap } from './filesCap';
import type { LedgerUsage } from './filesStore';
const MiB = 1024 * 1024;
let now: number, usage: LedgerUsage, size: number, usageReads: number, sizeReads: number, refused: jest.Mock, cap: GlobalFileCap;
beforeEach(() => {
    now = 1_800_000_000_000; usage = { reserved: 0, frees: [] }; size = 0; usageReads = 0; sizeReads = 0; refused = jest.fn();
    cap = new GlobalFileCap({ usage: async () => { usageReads++; return structuredClone(usage); }, dataSize: async () => { sizeReads++; return size; } }, refused, () => now);
});
test('400 MiB reserved by all senders is the limit; the refusal says when enough bytes free', async () => {
    usage = { reserved: 390 * MiB, frees: [{ at: now + 1_000_000, bytes: 5 * MiB }, { at: now + 2_000_000, bytes: 20 * MiB }] };
    await expect(cap.check(10 * MiB)).resolves.toBeUndefined();
    await expect(cap.check(10 * MiB + 1)).rejects.toMatchObject({ category: 'quota', retryAt: now + 1_000_000 });
    await expect(cap.check(20 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + 2_000_000 });
    expect(refused).toHaveBeenCalledTimes(2);
});
test('hard stop when the measured data size passes 450 MiB, whatever is reserved', async () => {
    size = 450 * MiB; await expect(cap.check(1)).resolves.toBeUndefined();
    size += 1; now += 60_001; await expect(cap.check(1)).rejects.toMatchObject({ category: 'quota', retryAt: now + 60_000 });
    expect(refused).toHaveBeenCalledTimes(1);
});
test('a free time already past becomes the next cleanup pass, never a time in the past', async () => {
    usage = { reserved: 400 * MiB, frees: [{ at: now - 5, bytes: 50 * MiB }] };
    await expect(cap.check(1)).rejects.toMatchObject({ retryAt: now + 60_000 });
});
test('usage is at most 10 s old, data size at most 60 s; own creates count at once', async () => {
    await cap.check(1); now += 10_000; await cap.check(1); expect([usageReads, sizeReads]).toEqual([1, 1]);
    cap.add(400 * MiB); await expect(cap.check(1)).rejects.toMatchObject({ category: 'quota' });
    now += 1; await cap.check(1); expect([usageReads, sizeReads]).toEqual([2, 1]);
    now += 50_000; await cap.check(1); expect([usageReads, sizeReads]).toEqual([3, 2]);
});
test('an unreadable usage refuses the create and is read again next time', async () => {
    const source = { usage: jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({ reserved: 0, frees: [] }), dataSize: async () => 0 };
    cap = new GlobalFileCap(source, refused, () => now);
    await expect(cap.check(1)).rejects.toThrow('down'); await expect(cap.check(1)).resolves.toBeUndefined();
});
