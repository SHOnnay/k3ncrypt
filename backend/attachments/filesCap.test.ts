import { randomUUID } from 'crypto';
import { GlobalFileCap } from './filesCap';
import { SPLIT_LIMITS, splitReservationBytes } from './filesLimits';
import type { LedgerUsage } from './filesStore';
const MiB = 1024 * 1024;
const YOUNG_OVERHEAD = SPLIT_LIMITS.GLOBAL_YOUNG_BYTES - 200 * MiB;
let now: number, usage: LedgerUsage, size: number, usageReads: number, sizeReads: number, refused: jest.Mock, cap: GlobalFileCap;
const free = (at: number, bytes: number, young = 0) => ({ at, bytes, young });
beforeEach(() => {
    now = 1_800_000_000_000; usage = { reserved: 0, young: 0, frees: [] }; size = 0; usageReads = 0; sizeReads = 0; refused = jest.fn();
    cap = new GlobalFileCap({ usage: async () => { usageReads++; return structuredClone(usage); }, dataSize: async () => { sizeReads++; return size; } }, refused, () => now);
});
test('400 MiB reserved by all senders is the limit; the refusal says when enough bytes free', async () => {
    usage = { reserved: 390 * MiB, young: 0, frees: [free(now + 1_000_000, 5 * MiB), free(now + 2_000_000, 20 * MiB)] };
    (await cap.reserve(10 * MiB, false, randomUUID())).release();
    await expect(cap.reserve(10 * MiB + 1, false, randomUUID())).rejects.toMatchObject({ category: 'quota', retryAt: now + 1_000_000 });
    await expect(cap.reserve(20 * MiB, false, randomUUID())).rejects.toMatchObject({ category: 'quota', retryAt: now + 2_000_000 });
    expect(refused).toHaveBeenCalledTimes(2);
});
test('accounts under 30 days old may hold 200 of the 400 MiB together; older ones still have room', async () => {
    usage = { reserved: 190 * MiB, young: 190 * MiB + YOUNG_OVERHEAD, frees: [free(now + 1_000_000, 50 * MiB, 0), free(now + 2_000_000, 50 * MiB, 50 * MiB)] };
    await cap.reserve(10 * MiB, true, randomUUID());
    await expect(cap.reserve(1, true, randomUUID())).rejects.toMatchObject({ category: 'quota', retryAt: now + 2_000_000 });
    await cap.reserve(200 * MiB, false, randomUUID()); await expect(cap.reserve(1, false, randomUUID())).rejects.toMatchObject({ category: 'quota' });
});
test('hard stop when the measured data size passes 450 MiB: creates and new chunks alike', async () => {
    size = 450 * MiB; await cap.reserve(1, false, randomUUID()); await cap.checkSize();
    size += 1; now += 60_001; const refusal = { category: 'quota', retryAt: now + 60_000 };
    await expect(cap.checkSize()).rejects.toMatchObject(refusal); await expect(cap.reserve(1, false, randomUUID())).rejects.toMatchObject(refusal);
});
test('a free time already past becomes the next cleanup pass, never a time in the past', async () => {
    usage = { reserved: 400 * MiB, young: 0, frees: [free(now - 5, 50 * MiB)] };
    await expect(cap.reserve(1, false, randomUUID())).rejects.toMatchObject({ retryAt: now + 60_000 });
});
test('usage is at most 10 s old, data size at most 60 s, and parallel calls share one read', async () => {
    await Promise.all([cap.reserve(1, false, randomUUID()), cap.reserve(1, false, randomUUID()), cap.reserve(1, false, randomUUID())]); now += 10_000; await cap.reserve(1, false, randomUUID()); expect([usageReads, sizeReads]).toEqual([1, 1]);
    now += 1; await cap.reserve(1, false, randomUUID()); expect([usageReads, sizeReads]).toEqual([2, 1]);
    now += 50_000; await cap.reserve(1, false, randomUUID()); expect([usageReads, sizeReads]).toEqual([3, 2]);
});
test('parallel reservations never pass the cap, and a released one gives its bytes back at once', async () => {
    const all = await Promise.allSettled(Array.from({ length: 200 }, () => cap.reserve(25 * MiB, false, randomUUID()))); const granted = all.filter(r => r.status === 'fulfilled');
    expect(granted).toHaveLength(16); await expect(cap.reserve(1, false, randomUUID())).rejects.toThrow('quota');
    granted[0].value.release(); await expect(cap.reserve(25 * MiB, false, randomUUID())).resolves.toBeDefined();
});
test('a refresh keeps reservations it may not have seen, and drops those it has', async () => {
    const open = await cap.reserve(300 * MiB, false, randomUUID()), done = await cap.reserve(100 * MiB, false, randomUUID()); done.commit(); usage.reserved = 100 * MiB;
    now += 10_001; await expect(cap.reserve(1, false, randomUUID())).rejects.toThrow('quota'); // 100 in the ledgers + 300 not written yet
    open.release(); await expect(cap.reserve(300 * MiB, false, randomUUID())).resolves.toBeDefined(); await expect(cap.reserve(1, false, randomUUID())).rejects.toThrow('quota');
});
test('an unreadable usage refuses the create and is read again next time', async () => {
    const source = { usage: jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({ reserved: 0, young: 0, frees: [] }), dataSize: async () => 0 };
    cap = new GlobalFileCap(source, refused, () => now);
    await expect(cap.reserve(1, false, randomUUID())).rejects.toThrow('down'); await expect(cap.reserve(1, false, randomUUID())).resolves.toBeDefined();
});
test('the young pool holds exactly eight full 25 MiB files', async () => {
    const full = splitReservationBytes(25 * MiB, 100); for (let n = 0; n < 8; n++) await cap.reserve(full, true, randomUUID()); await expect(cap.reserve(1, true, randomUUID())).rejects.toThrow('quota');
});
test('what can never fit is refused without a time', async () => {
    for (const [bytes, young] of [[SPLIT_LIMITS.GLOBAL_YOUNG_BYTES + 1, true], [SPLIT_LIMITS.GLOBAL_RESERVED_BYTES + 1, false]] as const) await expect(cap.reserve(bytes, young, randomUUID())).rejects.toMatchObject({ category: 'quota', retryAt: undefined });
});
test('freed bytes no longer count at once', async () => {
    (await cap.reserve(400 * MiB, false, 'a')).commit(); await expect(cap.reserve(1, false, 'b')).rejects.toThrow('quota'); cap.freed('a'); await expect(cap.reserve(400 * MiB, false, 'b')).resolves.toBeDefined();
});
test('when both the pool and the whole are full, a young sender is told the later of the two times', async () => {
    usage = { reserved: 400 * MiB, young: 200 * MiB + YOUNG_OVERHEAD, frees: [free(now + 1_000_000, 50 * MiB, 0), free(now + 2_000_000, 50 * MiB, 50 * MiB)] };
    await expect(cap.reserve(10 * MiB, true, randomUUID())).rejects.toMatchObject({ category: 'quota', retryAt: now + 2_000_000 });
    await expect(cap.reserve(10 * MiB, false, randomUUID())).rejects.toMatchObject({ category: 'quota', retryAt: now + 1_000_000 });
    expect(refused).toHaveBeenCalledTimes(2);
});
