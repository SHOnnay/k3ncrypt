import { FileError } from './fileLedger';
import { SPLIT_LIMITS } from './filesLimits';
import type { LedgerUsage } from './filesStore';

const USAGE_AGE = 10_000, SIZE_AGE = 60_000, CLEANUP_PASS = 60_000;
/** Bytes held for one create. commit(): they are (or may be) in a ledger now. release(): nothing was written. */
export interface Reservation { commit(): void; release(): void; }
interface Held { bytes: number; young: boolean; committed: number; }
/**
 * K3-209 D: caps for all senders together, so open signup cannot fill the files cluster: 400 MiB reserved, of which young
 * accounts may hold half. Refuses the create (fails closed), like the caps in db/storageCaps.ts. The ledger figures are
 * cached; what this process reserved since is added to them, so parallel creates cannot pass the cap (production runs one
 * instance).
 */
export class GlobalFileCap {
    private usage?: { at: number; value: LedgerUsage };
    private size?: { at: number; value: number };
    private readingUsage?: Promise<void>;
    private readingSize?: Promise<void>;
    private readonly held = new Map<string, Held>();
    private commits = 0;
    constructor(private readonly source: { usage(): Promise<LedgerUsage>; dataSize(): Promise<number> }, private readonly refused: () => void = () => undefined, private readonly now: () => number = Date.now) {}
    private async readUsage(): Promise<void> {
        const at = this.now(), seen = this.commits; const value = await this.source.usage(); this.usage = { at, value };
        // Only what was committed before the read began is surely part of its answer.
        for (const [id, h] of this.held) if (h.committed && h.committed <= seen) this.held.delete(id);
    }
    private async readSize(): Promise<void> { const at = this.now(); this.size = { at, value: await this.source.dataSize() }; }
    private async freshUsage(): Promise<void> { if (!this.usage || this.now() - this.usage.at > USAGE_AGE) await (this.readingUsage ??= this.readUsage().finally(() => { this.readingUsage = undefined; })); }
    private async freshSize(): Promise<void> { if (!this.size || this.now() - this.size.at > SIZE_AGE) await (this.readingSize ??= this.readSize().finally(() => { this.readingSize = undefined; })); }
    /** When `short` bytes are free again. */
    private freeAt(short: number, bytes: (free: LedgerUsage['frees'][number]) => number): number { return this.usage?.value.frees.find(f => (short -= bytes(f)) <= 0)?.at ?? 0; }
    /** Bytes that are due already go with the next cleanup pass. */
    private refuse(...times: number[]): never { this.refused(); throw new FileError('quota', Math.max(...times, this.now() + CLEANUP_PASS)); }
    /** Hard stop on what the cluster really holds, for creates and for new chunks. */
    async checkSize(): Promise<void> { await this.freshSize(); if (this.size!.value > SPLIT_LIMITS.GLOBAL_DATA_BYTES) this.refuse(this.freeAt(0, f => f.bytes)); }
    async reserve(bytes: number, young: boolean, transferId: string): Promise<Reservation> {
        await this.checkSize(); await this.freshUsage();
        const limit = young ? SPLIT_LIMITS.GLOBAL_YOUNG_BYTES : SPLIT_LIMITS.GLOBAL_RESERVED_BYTES;
        // Waiting never helps this one, so no time is given.
        if (bytes > limit) { this.refused(); throw new FileError('quota'); }
        // No await from here on: the check and the reservation are one step.
        const { value } = this.usage!; let all = value.reserved + bytes, fresh = value.young + bytes;
        for (const h of this.held.values()) { all += h.bytes; if (h.young) fresh += h.bytes; }
        const over = all - SPLIT_LIMITS.GLOBAL_RESERVED_BYTES, youngOver = young ? fresh - SPLIT_LIMITS.GLOBAL_YOUNG_BYTES : 0;
        if (over > 0 || youngOver > 0) this.refuse(over > 0 ? this.freeAt(over, f => f.bytes) : 0, youngOver > 0 ? this.freeAt(youngOver, f => f.young) : 0);
        const held: Held = { bytes, young, committed: 0 }; this.held.set(transferId, held);
        return { commit: () => { held.committed = ++this.commits; }, release: () => { this.freed(transferId); } };
    }
    /** A ledger commit ended this transfer. Without this, create and cancel in a loop would fill the cap until the next refresh. */
    freed(transferId: string): void { this.held.delete(transferId); }
}
