import { FileError } from './fileLedger';
import { SPLIT_LIMITS } from './filesLimits';
import type { LedgerUsage } from './filesStore';

const USAGE_AGE = 10_000, SIZE_AGE = 60_000, CLEANUP_PASS = 60_000;
/**
 * K3-209 D: one cap for all senders together, so open signup cannot fill the files cluster. Refuses the create (fails
 * closed), like the caps in db/storageCaps.ts. Both figures are cached; concurrent creates can overshoot a little.
 */
export class GlobalFileCap {
    private usage?: { at: number; value: LedgerUsage };
    private size?: { at: number; value: number };
    constructor(private readonly source: { usage(): Promise<LedgerUsage>; dataSize(): Promise<number> }, private readonly refused: () => void = () => undefined, private readonly now: () => number = Date.now) {}
    async check(needed: number): Promise<void> {
        const at = this.now();
        if (!this.usage || at - this.usage.at > USAGE_AGE) this.usage = { at, value: await this.source.usage() };
        if (!this.size || at - this.size.at > SIZE_AGE) this.size = { at, value: await this.source.dataSize() };
        const { reserved, frees } = this.usage.value; let short = reserved + needed - SPLIT_LIMITS.GLOBAL_RESERVED_BYTES;
        if (short <= 0 && this.size.value <= SPLIT_LIMITS.GLOBAL_DATA_BYTES) return;
        this.refused();
        const free = frees.find(f => (short -= f.bytes) <= 0);
        // Bytes that are due already go with the next cleanup pass.
        throw new FileError('quota', Math.max(free?.at ?? 0, at + CLEANUP_PASS));
    }
    /** Counts a create of this process at once instead of at the next refresh. */
    add(bytes: number): void { if (this.usage) this.usage.value.reserved += bytes; }
}
