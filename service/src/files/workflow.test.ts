import { randomUUID, webcrypto } from 'crypto';
import { FileTransferWorkflow, type FileGateway, type FileOutput, type SealedFileCache } from './workflow';
import { FILE_LIMITS as L, parseFileReference, serializeFileReference, type FileBinding, type FileStatus, type WireObject } from './protocol';
import { FileTransferState } from './state';
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
const binding: FileBinding = { conversationId: randomUUID(), senderParticipantId: randomUUID(), recipientParticipantId: randomUUID(), senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
const recipient: FileBinding = { conversationId: binding.conversationId, senderParticipantId: binding.recipientParticipantId, recipientParticipantId: binding.senderParticipantId, senderIdentityReference: binding.recipientIdentityReference, recipientIdentityReference: binding.senderIdentityReference };
class Gateway implements FileGateway {
    file!: FileStatus; objects = new Map<number, WireObject>(); uploads: number[] = []; failAfterAccept = false; failBeforeAccept = false; gate?: Promise<void>; chunkEntered?: () => void; tamper = false; cancelCount = 0;
    async create(b: FileBinding, size: number): Promise<FileStatus> { const createdAt = Date.now(); this.file = { version: 2, context: { ...b, transferId: randomUUID(), fileSize: size, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: Math.ceil(size / L.MAX_CHUNK_SIZE) }, createdAt, expiresAt: createdAt + L.TRANSFER_EXPIRY, state: 'incomplete', indices: [] }; return structuredClone(this.file); }
    async status(): Promise<FileStatus> { return structuredClone(this.file); }
    async put(_id: string, index: 'manifest' | number, v: WireObject): Promise<FileStatus> { if (index === 'manifest') this.file.manifest = v; else { if (this.failBeforeAccept) { this.failBeforeAccept = false; throw new Error('Network unavailable.'); } this.uploads.push(index); this.objects.set(index, v); if (!this.file.indices.includes(index)) this.file.indices.push(index); if (this.failAfterAccept) { this.failAfterAccept = false; throw new Error('Network unavailable.'); } } await this.gate; return this.status(); }
    async complete(): Promise<FileStatus> { this.file.state = 'available'; return this.status(); }
    async chunk(_id: string, index: number): Promise<WireObject> { this.chunkEntered?.(); await this.gate; const value = { ...this.objects.get(index)! }; if (this.tamper) value.ciphertext = (value.ciphertext[0] === 'A' ? 'B' : 'A') + value.ciphertext.slice(1); return value; }
    async cancel(): Promise<void> { this.cancelCount++; this.file.state = 'canceled'; }
}
const cache = (): SealedFileCache => { const values = new Map<string, WireObject>(); return { get: async i => values.get(i), put: async (i, v) => { values.set(i, structuredClone(v)); }, clear: async () => { values.clear(); } }; };
const source = (size = L.MAX_CHUNK_SIZE + 7) => ({ size, name: '../risky.svg', type: 'text/html<script>', read: jest.fn(async (offset: number, count: number) => Uint8Array.from({ length: count }, (_, i) => (offset + i) % 251)) });
const output = () => { const pieces: Uint8Array[] = []; let finished = false; let discarded = false; const out: FileOutput<{ name: string; bytes: number }> = { write: async v => { pieces.push(new Uint8Array(v)); }, finish: async m => { finished = true; return { name: m.filename, bytes: pieces.reduce((s, v) => s + v.length, 0) }; }, discard: async () => { discarded = true; pieces.length = 0; } }; return { out, pieces, finished: () => finished, discarded: () => discarded }; };
test('new send is V2 only, bounded source reads, recipient authenticates output before completion', async () => {
    const gateway = new Gateway(); let reference = ''; const src = source();
    const sender = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; });
    await sender.send(src); expect(sender.state.value.phase).toBe('WaitingForRecipient'); expect(gateway.uploads).toEqual([0, 1]); expect(src.read.mock.calls.map(v => v[1])).toEqual([L.MAX_CHUNK_SIZE, 7]);
    expect(parseFileReference(reference).version).toBe(2); expect(reference.startsWith('k3ncrypt-media-v1:')).toBe(false);
    const receiver = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {}); const target = output();
    await expect(receiver.receive(reference, async () => target.out)).resolves.toEqual({ name: '_risky.svg', bytes: src.size });
    expect(receiver.state.value.phase).toBe('Complete'); expect(target.finished()).toBe(true);
});
test('lost acknowledgement reconciles server truth and uploads only missing sealed objects', async () => {
    const gateway = new Gateway(); gateway.failAfterAccept = true; const src = source();
    const sender = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async () => {});
    await sender.send(src); expect(sender.state.value).toMatchObject({ phase: 'Failed', retryable: true });
    const accepted = structuredClone(gateway.objects.get(0)); await sender.retry();
    expect(sender.state.value.phase).toBe('WaitingForRecipient'); expect(gateway.uploads).toEqual([0, 1]); expect(gateway.objects.get(0)).toEqual(accepted); expect(src.read).toHaveBeenCalledTimes(2);
});
test('unverified/identity replacement authority fails closed before create or publication', async () => {
    const gateway = new Gateway(); const s = new FileTransferWorkflow(gateway, async () => { throw new Error('Verified unchanged contact required.'); }, async () => cache(), async () => {});
    await s.send(source(1)); expect(gateway.file).toBeUndefined(); expect(s.state.value.phase).toBe('Failed');
    let calls = 0; const publish = jest.fn(); const changed = new FileTransferWorkflow(gateway, async () => ++calls > 1 ? { ...binding, recipientIdentityReference: fp('M') } : binding, async () => cache(), publish);
    await changed.send(source(1)); expect(changed.state.value.phase).toBe('Failed'); expect(publish).not.toHaveBeenCalled();
});
test('version stripping, unsupported version and identity substitution never reach output', async () => {
    const gateway = new Gateway(); let reference = ''; const s = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; }); await s.send(source(1));
    const r = parseFileReference(reference);
    for (const version of [undefined, 1, 3]) expect(() => serializeFileReference({ ...r, version } as typeof r)).toThrow();
    const substituted = serializeFileReference({ ...r, context: { ...r.context, recipientIdentityReference: fp('M') } }); const createOutput = jest.fn();
    const recv = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {}); await recv.receive(substituted, createOutput); expect(createOutput).not.toHaveBeenCalled();
});
test('tamper/missing chunk never exposes final output; partial plaintext discarded', async () => {
    const gateway = new Gateway(); let reference = ''; const s = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; }); await s.send(source());
    gateway.tamper = true; const target = output(); const recv = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {});
    expect(await recv.receive(reference, async () => target.out)).toBeUndefined(); expect(target.finished()).toBe(false); expect(target.discarded()).toBe(true);
    gateway.tamper = false; gateway.file.indices = [0]; const factory = jest.fn(); await recv.receive(reference, factory); expect(factory).not.toHaveBeenCalled();
});
test('cancel mid upload and stale acknowledgement cannot resurrect terminal state; repeated cancel safe', async () => {
    const gateway = new Gateway(); let release!: () => void; gateway.gate = new Promise<void>(resolve => { release = resolve; }); const publish = jest.fn();
    const s = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), publish); const send = s.send(source());
    while (!gateway.file?.manifest) await new Promise(resolve => setTimeout(resolve, 1)); s.cancel(); s.cancel(); release(); await send;
    expect(s.state.value.phase).toBe('Canceled'); expect(publish).not.toHaveBeenCalled(); expect(gateway.objects.size).toBe(0);
});
test('cancel mid download discards output and stale chunk completion cannot claim complete', async () => {
    const gateway = new Gateway(); let reference = ''; const s = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; }); await s.send(source());
    let release!: () => void; gateway.gate = new Promise<void>(resolve => { release = resolve; }); const target = output();
    let entered!: () => void; const downloading = new Promise<void>(resolve => { entered = resolve; }); gateway.chunkEntered = entered;
    const recv = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {}); const promise = recv.receive(reference, async () => target.out);
    // Downloading is entered before asynchronous manifest authentication/output setup.
    // Wait for the actual blocked chunk read, not an arbitrary crypto timing delay.
    await downloading; recv.cancel(); release(); await promise;
    expect(recv.state.value.phase).toBe('Canceled'); expect(target.finished()).toBe(false); expect(target.discarded()).toBe(true);
});
test('full output storage fails once and does not retry forever; new process does not pretend sender can resume', async () => {
    const gateway = new Gateway(); let reference = ''; const s = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; }); await s.send(source(1));
    const recv = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {}); const factory = jest.fn(async () => { throw new Error('Not enough local storage space.'); }); await recv.receive(reference, factory); expect(factory).toHaveBeenCalledTimes(1); expect(recv.state.value.failure).toBe('Not enough local storage.');
    const restarted = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async () => {}); await restarted.retry(); expect(restarted.state.value.phase).toBe('Idle');
});
test('typed state transitions reject terminal resurrection and obsolete generations', () => {
    const s = new FileTransferState(); const g = s.begin(1); expect(s.move(g, 'Complete')).toBe(false); s.cancel(); expect(s.move(g, 'Uploading')).toBe(false); const next = s.begin(1); expect(s.move(g, 'Encrypting')).toBe(false); s.move(next, 'Failed'); expect(s.move(next, 'Encrypting')).toBe(false);
});

test('evicted already-produced ciphertext forces restart rather than re-encryption or nonce/object-count expansion', async () => {
    const gateway = new Gateway(); gateway.failBeforeAccept = true; const src = source(); const disk = cache();
    const sender = new FileTransferWorkflow(gateway, async () => binding, async () => disk, async () => {});
    await sender.send(src); expect(sender.state.value).toMatchObject({ phase: 'Failed', retryable: true });
    const original = disk.get.bind(disk); jest.spyOn(disk, 'get').mockImplementation(async index => index === '0' ? undefined : original(index));
    await sender.retry(); expect(sender.state.value).toMatchObject({ phase: 'RestartRequired', retryable: false }); expect(src.read).toHaveBeenCalledTimes(1); expect(gateway.uploads).toEqual([]);
});
// Invariant: file transfer requires a verified, unchanged identity, in BOTH directions.
// A pinned-but-unverified (or reset/changed) sender must not get bytes opened on this device.
test('receive requires a verified unchanged contact before any fetch and on every chunk', async () => {
    const gateway = new Gateway(); let reference = '';
    const sender = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; });
    await sender.send(source());
    const unverified = jest.fn(async (verified: boolean) => {
        if (verified) throw Object.assign(new Error('Verified unchanged contact required.'), { safeDiagnosticCode: 'VERIFICATION_REQUIRED' });
        return recipient;
    });
    const status = jest.spyOn(gateway, 'status'); const chunk = jest.spyOn(gateway, 'chunk');
    const receiver = new FileTransferWorkflow(gateway, unverified, async () => cache(), async () => {}); const target = output();
    await expect(receiver.receive(reference, async () => target.out)).resolves.toBeUndefined();
    expect(unverified.mock.calls.every(([verified]) => verified === true)).toBe(true);
    expect(status).not.toHaveBeenCalled(); expect(chunk).not.toHaveBeenCalled(); expect(target.finished()).toBe(false);
    expect(receiver.state.value.diagnosticCode).toBe('VERIFICATION_REQUIRED');

    let checks = 0;
    const revokedMidway = jest.fn(async (verified: boolean) => {
        if (verified && ++checks > 2) throw Object.assign(new Error('Verified unchanged contact required.'), { safeDiagnosticCode: 'VERIFICATION_REQUIRED' });
        return recipient;
    });
    const second = new FileTransferWorkflow(gateway, revokedMidway, async () => cache(), async () => {}); const partial = output();
    await expect(second.receive(reference, async () => partial.out)).resolves.toBeUndefined();
    expect(revokedMidway.mock.calls.every(([verified]) => verified === true)).toBe(true);
    expect(partial.finished()).toBe(false);
});

// M3a: the server bundle is fetched once per transfer; every per-chunk re-check is local only.
test('receive refreshes contact authority from the server once, then checks locally per chunk', async () => {
    const gateway = new Gateway(); let reference = '';
    const sender = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; });
    await sender.send(source(3 * L.MAX_CHUNK_SIZE));
    const authority = jest.fn(async (_verified: boolean, _refresh?: boolean) => recipient);
    const receiver = new FileTransferWorkflow(gateway, authority, async () => cache(), async () => {}); const target = output();
    await expect(receiver.receive(reference, async () => target.out)).resolves.toBeDefined();
    expect(authority.mock.calls.filter(([, refresh]) => refresh === true)).toHaveLength(1);
    expect(authority.mock.calls.filter(([, refresh]) => refresh === false).length).toBeGreaterThanOrEqual(3);
    expect(authority.mock.calls.every(([verified]) => verified === true)).toBe(true);
});

// UX A3: a single-chunk download showed "Downloading… 0%" for the whole fetch. Progress follows bytes as they arrive.
test('download progress advances while a chunk streams in, not only after it completes', async () => {
    class StreamingGateway extends Gateway {
        async chunk(id: string, index: number, signal?: AbortSignal, onBytes?: (received: number) => void): Promise<WireObject> {
            const value = await super.chunk(id, index);
            const wire = value.ciphertext.length + 200;
            for (const share of [0.25, 0.5, 0.75, 1]) onBytes?.(Math.floor(wire * share));
            void signal; return value;
        }
    }
    const gateway = new StreamingGateway(); let reference = ''; const size = 200_000;
    await new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; }).send(source(size));
    const events: { phase: string; bytes: number; total: number }[] = [];
    const receiver = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {}, p => events.push({ phase: p.phase, bytes: p.bytes, total: p.total }));
    await receiver.receive(reference, async () => output().out);
    const midway = events.filter(e => e.phase === 'Downloading' && e.total === size && e.bytes > 0 && e.bytes < size);
    expect(midway.length).toBeGreaterThanOrEqual(2);
    expect(midway.map(e => e.bytes)).toEqual([...midway.map(e => e.bytes)].sort((a, b) => a - b));
    expect(receiver.state.value.phase).toBe('Complete');
});

// Part A2 bug 3: upload progress jumped once per 256 KiB chunk. It follows bytes as each chunk is sent.
test('upload progress advances while a chunk is being sent, not only after it is accepted', async () => {
    class StreamingGateway extends Gateway {
        async put(id: string, index: 'manifest' | number, value: WireObject, signal?: AbortSignal, onBytes?: (sent: number) => void): Promise<FileStatus> {
            if (index !== 'manifest') { const wire = value.ciphertext.length; for (const share of [0.25, 0.5, 0.75, 1]) onBytes?.(Math.floor(wire * share)); }
            void signal; return super.put(id, index, value);
        }
    }
    const events: { phase: string; bytes: number }[] = []; const size = 200_000;
    const sender = new FileTransferWorkflow(new StreamingGateway(), async () => binding, async () => cache(), async () => {}, p => events.push({ phase: p.phase, bytes: p.bytes }));
    await sender.send(source(size));
    const midway = events.filter(e => e.phase === 'Uploading' && e.bytes > 0 && e.bytes < size);
    expect(midway.length).toBeGreaterThanOrEqual(2);
    expect(midway.map(e => e.bytes)).toEqual([...midway.map(e => e.bytes)].sort((a, b) => a - b));
    expect(Math.max(...events.filter(e => e.phase === 'Uploading').map(e => e.bytes))).toBeLessThanOrEqual(size);
});
// K3-209 option A: after a verified, finished download the recipient releases the file on the relay (frees sender quota).
test('a finished, verified download releases the relay copy once; a failed or tampered download never does', async () => {
    const gateway = new Gateway(); let reference = ''; const s = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; }); await s.send(source());
    const sentCancels = gateway.cancelCount;
    gateway.tamper = true; const recv = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {});
    expect(await recv.receive(reference, async () => output().out)).toBeUndefined(); expect(gateway.cancelCount).toBe(sentCancels);
    const failing = output(); failing.out.finish = async () => { throw new Error('Not enough local storage space.'); };
    gateway.tamper = false; expect(await recv.receive(reference, async () => failing.out)).toBeUndefined(); expect(gateway.cancelCount).toBe(sentCancels);
    await expect(recv.receive(reference, async () => output().out)).resolves.toMatchObject({ bytes: L.MAX_CHUNK_SIZE + 7 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(gateway.cancelCount).toBe(sentCancels + 1); expect(recv.state.value.phase).toBe('Complete');
});
test('a relay that refuses the release (old relay) does not fail a finished download', async () => {
    const gateway = new Gateway(); let reference = ''; const s = new FileTransferWorkflow(gateway, async () => binding, async () => cache(), async r => { reference = r; }); await s.send(source(1));
    gateway.cancel = async () => { throw new Error('File authorization rejected.'); };
    const recv = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {});
    await expect(recv.receive(reference, async () => output().out)).resolves.toMatchObject({ bytes: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(recv.state.value.phase).toBe('Complete');
});
// K3-209 D (ADR 0011): larger files and the sender's 1 / 3 / 7-day choice.
const DAY = L.TRANSFER_EXPIRY; const MiB = 1024 * 1024;
const limitsRefused = () => Object.assign(new Error('File limits refused.'), { safeDiagnosticCode: 'FILE_LIMITS_REFUSED' });
class RetentionGateway extends Gateway {
    creates: unknown[][] = []; refuse: (days: number | undefined, size: number) => Error | undefined = () => undefined; lifetime?: number;
    async create(b: FileBinding, size: number, ...rest: unknown[]): Promise<FileStatus> {
        const [, days] = rest as [AbortSignal, number | undefined]; this.creates.push([size, ...rest.slice(1)]);
        const refused = this.refuse(days, size); if (refused) throw refused;
        const status = await super.create(b, size); this.file.expiresAt = status.expiresAt = status.createdAt + (this.lifetime ?? (days ?? 1) * DAY); return status;
    }
}
const sender = (gateway: FileGateway, published: string[] = [], cacheSizes: number[] = []) => new FileTransferWorkflow(gateway, async () => binding, async size => { cacheSizes.push(size); return cache(); }, async r => { published.push(r); });
test('a 25 MiB file kept 7 days goes both ways: 100 chunks, right lifetime, same bytes size', async () => {
    const gateway = new RetentionGateway(); const published: string[] = []; const cacheSizes: number[] = []; const s = sender(gateway, published, cacheSizes);
    await s.send(source(25 * MiB), { largeFiles: true, retentionDays: 7 });
    expect(s.state.value.phase).toBe('WaitingForRecipient'); expect(gateway.creates).toEqual([[25 * MiB, 7]]); expect(gateway.uploads).toHaveLength(100); expect(cacheSizes).toEqual([25 * MiB]);
    const reference = parseFileReference(published[0]); expect(reference.expiresAt - reference.createdAt).toBe(7 * DAY);
    const receiver = new FileTransferWorkflow(gateway, async () => recipient, async () => cache(), async () => {});
    await expect(receiver.receive(published[0], async () => output().out)).resolves.toMatchObject({ bytes: 25 * MiB });
}, 60_000);
test('the default is 1 day and never names a retention, so a relay without the files cluster accepts it', async () => {
    for (const options of [undefined, {}, { largeFiles: true }, { largeFiles: true, retentionDays: 1 as const }]) { const gateway = new RetentionGateway(); await sender(gateway).send(source(1), options); expect(gateway.creates).toEqual([[1]]); }
});
test('with larger files off, a 3 or 7-day choice is ignored and more than 8 MiB never reaches the relay', async () => {
    const gateway = new RetentionGateway(); await sender(gateway).send(source(1), { retentionDays: 7 }); expect(gateway.creates).toEqual([[1]]);
    const s = sender(gateway); await s.send(source(8 * MiB + 1), { retentionDays: 7 }); expect(gateway.creates).toHaveLength(1); expect(s.state.value.failure).toBe('File must be between 1 byte and 8 MiB.');
});
test('with larger files on, more than 25 MiB never reaches the relay', async () => {
    const gateway = new RetentionGateway(); const s = sender(gateway); await s.send(source(25 * MiB + 1), { largeFiles: true }); expect(gateway.creates).toEqual([]); expect(s.state.value.failure).toBe('File must be between 1 byte and 25 MiB.');
});
test('a refused 3 or 7-day choice is retried once for 1 day without the field, and the sender is told', async () => {
    const gateway = new RetentionGateway(); gateway.refuse = days => days === undefined ? undefined : limitsRefused(); const published: string[] = []; const s = sender(gateway, published);
    await s.send(source(8 * MiB), { largeFiles: true, retentionDays: 3 });
    expect(gateway.creates).toEqual([[8 * MiB, 3], [8 * MiB]]); expect(s.state.value).toMatchObject({ phase: 'WaitingForRecipient', keptOneDay: true });
    const reference = parseFileReference(published[0]); expect(reference.expiresAt - reference.createdAt).toBe(DAY);
}, 30_000);
test('no retry for a file over 8 MiB, for a 1-day file, or a second time', async () => {
    const attempts = async (size: number, retentionDays: 1 | 3) => { const gateway = new RetentionGateway(); gateway.refuse = limitsRefused; const s = sender(gateway); await s.send(source(size), { largeFiles: true, retentionDays }); expect(s.state.value).toMatchObject({ phase: 'Failed', retryable: false, diagnosticCode: 'FILE_LIMITS_REFUSED' }); expect(s.state.value.keptOneDay).toBeUndefined(); return gateway.creates; };
    expect(await attempts(8 * MiB + 1, 3)).toEqual([[8 * MiB + 1, 3]]);
    expect(await attempts(1, 1)).toEqual([[1]]);
    expect(await attempts(1, 3)).toEqual([[1, 3], [1]]);
});
test('only a limits refusal is retried; a full quota says when space frees', async () => {
    for (const error of [new Error('Network unavailable.'), Object.assign(new Error('File quota reached.'), { safeDiagnosticCode: 'FILE_QUOTA_EXCEEDED', retryAt: 1_700_000_000_000 })]) {
        const gateway = new RetentionGateway(); gateway.refuse = () => error; const s = sender(gateway); await s.send(source(1), { largeFiles: true, retentionDays: 7 });
        expect(gateway.creates).toEqual([[1, 7]]); expect(s.state.value.phase).toBe('Failed'); expect(s.state.value.retryAt).toBe('retryAt' in error ? 1_700_000_000_000 : undefined);
    }
});
test('cancel during the refused create stops the retry', async () => {
    const gateway = new RetentionGateway(); const s = sender(gateway); gateway.refuse = () => { s.cancel(); return limitsRefused(); };
    await s.send(source(1), { largeFiles: true, retentionDays: 7 }); expect(gateway.creates).toHaveLength(1); expect(s.state.value.phase).toBe('Canceled');
});
test('a relay that answers with another lifetime or size than asked is refused before any upload', async () => {
    for (const [asked, given] of [[1, 7], [7, 1], [3, 7]] as const) { const gateway = new RetentionGateway(); gateway.lifetime = given * DAY; const s = sender(gateway); await s.send(source(1), { largeFiles: true, retentionDays: asked }); expect(s.state.value.phase).toBe('Failed'); expect(gateway.uploads).toEqual([]); expect(gateway.cancelCount).toBe(1); }
    const gateway = new RetentionGateway(); const create = gateway.create.bind(gateway); gateway.create = async (b, _size, ...rest) => create(b, 2, ...rest); const s = sender(gateway); await s.send(source(1)); expect(s.state.value.phase).toBe('Failed'); expect(gateway.uploads).toEqual([]);
});
