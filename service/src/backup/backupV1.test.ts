import { readFileSync } from 'fs';
import { resolve } from 'path';
import { BACKUP_WORDS } from './backupWords';
import { archiveKeyFor, backupFileName, generateRecoveryKey, generateRecoveryKeyFrom, recoveryWordsFor, sealBackupArchive, sealBackupArchiveWithNonce } from './backupV1';
import { openBackupArchive, parseRecoveryWords } from './backupV1Open';

// Same file as Android's app/src/test/resources/backup-v1/fixture.properties, made independently with Node crypto.
const fixtureText = readFileSync(resolve(__dirname, '../../../protocol-fixtures/v1/backup-v1.properties'), 'utf8');
// Web history vector, made with Node crypto from a hand-built JSON string (not this code), for Android to check later.
const webHistoryText = readFileSync(resolve(__dirname, '../../../protocol-fixtures/v1/backup-v1-web-history.properties'), 'utf8');
const property = (name: string, text = fixtureText): string => {
    const line = text.split('\n').find((entry) => entry.startsWith(`${name}=`));
    if (!line) throw new Error(`missing fixture ${name}`);
    return line.slice(name.length + 1).trim();
};
const fromHex = (value: string): Uint8Array => Uint8Array.from(value.match(/../g) ?? [], (pair) => parseInt(pair, 16));
const hex = (name: string, text = fixtureText): Uint8Array => fromHex(property(name, text));
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const kitRecords = [{ ns: 'contact-nickname', id: 'hash-1', v: new TextEncoder().encode('Ammu') }];

describe('Backup v1 known answers (Android fixture)', () => {
    it('has the same 256 words as Android, unique by their first 4 letters', () => {
        expect(BACKUP_WORDS).toHaveLength(256);
        expect(new Set(BACKUP_WORDS.map((word) => word.slice(0, 4))).size).toBe(256);
        expect(BACKUP_WORDS.every((word) => /^[a-z]{4,8}$/.test(word))).toBe(true);
        expect([BACKUP_WORDS[0], BACKUP_WORDS[255]]).toEqual(['able', 'indoor']);
    });

    it('derives the fixture words and archive key from the fixture entropy', async () => {
        expect((await recoveryWordsFor(hex('entropyHex'))).join(' ')).toBe(property('words'));
        expect(toHex(await archiveKeyFor(hex('entropyHex')))).toBe(property('archiveKeyHex'));
    });

    it('seals the fixture identity kit byte for byte', async () => {
        const sealed = await sealBackupArchiveWithNonce('identity-kit', kitRecords, 1_800_000_000_000, hex('archiveKeyHex'), hex('kitNonceHex'));
        expect(toHex(sealed)).toBe(property('kitSealedHex'));
    });

    it('seals the web history vector (several records, empty and binary values) byte for byte, and opens it', async () => {
        const records = [0, 1, 2, 3].map((index) => {
            const [ns, id, value] = property(`record${index}`, webHistoryText).split('|');
            return { ns, id, v: fromHex(value) };
        });
        const createdAt = Number(property('historyCreatedAt', webHistoryText));
        expect(property('archiveKeyHex', webHistoryText)).toBe(property('archiveKeyHex'));
        const sealed = await sealBackupArchiveWithNonce('history', records, createdAt, hex('archiveKeyHex'), hex('historyNonceHex', webHistoryText));
        expect(toHex(sealed)).toBe(property('historySealedHex', webHistoryText));
        const opened = await openBackupArchive(sealed, hex('archiveKeyHex'), 'history');
        expect(opened.records.map((record) => [record.ns, record.id, toHex(record.v)])).toEqual(records.map((record) => [record.ns, record.id, toHex(record.v)]));
        await expect(openBackupArchive(sealed, hex('archiveKeyHex'), 'identity-kit')).rejects.toThrow('not the expected backup file');
    });

    it('opens the fixture kit with the fixture key, and only as a kit', async () => {
        const opened = await openBackupArchive(hex('kitSealedHex'), hex('archiveKeyHex'), 'identity-kit');
        expect(opened.createdAt).toBe(1_800_000_000_000);
        expect(opened.records).toHaveLength(1);
        expect(opened.records[0].ns).toBe('contact-nickname');
        expect(new TextDecoder().decode(opened.records[0].v)).toBe('Ammu');
        await expect(openBackupArchive(hex('kitSealedHex'), hex('archiveKeyHex'), 'history')).rejects.toThrow('not the expected backup file');
    });
});

describe('Backup v1 fails closed', () => {
    it('never opens with a wrong key or a changed byte anywhere', async () => {
        const wrong = hex('archiveKeyHex'); wrong[0] ^= 1;
        await expect(openBackupArchive(hex('kitSealedHex'), wrong, 'identity-kit')).rejects.toThrow('Wrong recovery words or a damaged backup');
        const sealed = hex('kitSealedHex');
        for (let index = 5; index < sealed.byteLength; index += 1) {
            const tampered = sealed.slice(); tampered[index] ^= 0x01;
            await expect(openBackupArchive(tampered, hex('archiveKeyHex'), 'identity-kit')).rejects.toThrow();
        }
    });

    it('refuses a kit relabelled as history (the kind byte is in the AAD)', async () => {
        const relabelled = hex('kitSealedHex'); relabelled[4] = 2;
        await expect(openBackupArchive(relabelled, hex('archiveKeyHex'), 'history')).rejects.toThrow('Wrong recovery words or a damaged backup');
    });

    it('refuses short files and a wrong magic', async () => {
        await expect(openBackupArchive(hex('kitSealedHex').slice(0, 33), hex('archiveKeyHex'), 'identity-kit')).rejects.toThrow('Not a K3NCRYPT backup');
        const magic = hex('kitSealedHex'); magic[0] = 0;
        await expect(openBackupArchive(magic, hex('archiveKeyHex'), 'identity-kit')).rejects.toThrow('Not a K3NCRYPT backup');
    });

    it('rejects bad key and nonce sizes when sealing', async () => {
        await expect(sealBackupArchive('history', [], 1, new Uint8Array(31))).rejects.toThrow();
        await expect(sealBackupArchiveWithNonce('history', [], 1, new Uint8Array(32).fill(1), new Uint8Array(11))).rejects.toThrow();
        await expect(sealBackupArchive('history', [], 1, new Uint8Array(32))).rejects.toThrow('damaged');
        await expect(recoveryWordsFor(new Uint8Array(22))).rejects.toThrow();
    });
});

describe('Backup v1 words', () => {
    it('parses typed words with spaces, case and 4-letter prefixes; a wrong word is caught', async () => {
        const words = property('words').split(' ');
        const typed = words.map((word) => word.slice(0, 4).toUpperCase()).join('  ');
        const parsed = await parseRecoveryWords(typed);
        expect(parsed.kind).toBe('ok');
        if (parsed.kind === 'ok') expect(toHex(parsed.archiveKey)).toBe(property('archiveKeyHex'));
        expect((await parseRecoveryWords([words[1], words[0], ...words.slice(2)].join(' '))).kind).toBe('checksum-mismatch');
        expect(await parseRecoveryWords(words.slice(1).join(' '))).toEqual({ kind: 'wrong-count' });
        expect(await parseRecoveryWords([...words.slice(0, 2), 'zzzz', ...words.slice(3)].join(' '))).toEqual({ kind: 'unknown-word', position: 3, word: 'zzzz' });
    });

    it('makes random keys, never the same twice, that round-trip through their words', async () => {
        const a = await generateRecoveryKey();
        const b = await generateRecoveryKey();
        expect(a.words).toHaveLength(24);
        expect(a.words).not.toEqual(b.words);
        const parsed = await parseRecoveryWords(a.words.join(' '));
        expect(parsed.kind).toBe('ok');
        if (parsed.kind === 'ok') expect(toHex(parsed.archiveKey)).toBe(toHex(a.archiveKey));
    });

    it('wipes the entropy it was given after making a key', async () => {
        let seen: Uint8Array | undefined;
        await generateRecoveryKeyFrom((bytes) => { bytes.set(hex('entropyHex')); seen = bytes; return bytes; });
        expect(seen && seen.every((byte) => byte === 0)).toBe(true);
    });
});

describe('Backup v1 archives', () => {
    it('round-trips with a fresh random nonce each time, including empty and binary values', async () => {
        const key = new Uint8Array(32).fill(7);
        const records = [{ ns: 'web:product-messages', id: 'room-1', v: new TextEncoder().encode('hello') }, { ns: 'web:x', id: 'empty', v: new Uint8Array(0) }, { ns: 'web:y', id: 'bin', v: Uint8Array.from([0, 255, 62, 63]) }];
        const one = await sealBackupArchive('history', records, 5, key);
        const two = await sealBackupArchive('history', records, 5, key);
        expect(toHex(one)).not.toBe(toHex(two));
        const opened = await openBackupArchive(one, key, 'history');
        expect(opened.createdAt).toBe(5);
        expect(opened.records.map((record) => [record.ns, record.id, toHex(record.v)])).toEqual(records.map((record) => [record.ns, record.id, toHex(record.v)]));
    });

    it('names web files with a web- part and a local yyyyMMdd-HHmm stamp', () => {
        const at = new Date(2026, 11, 2, 9, 5).getTime();
        expect(backupFileName('identity-kit', at)).toBe('k3ncrypt-web-identity-kit-20261202-0905.k3b');
        expect(backupFileName('history', at)).toBe('k3ncrypt-web-history-20261202-0905.k3b');
        // Android's restore looks for these prefixes; web files must never match them.
        expect(backupFileName('identity-kit', at).startsWith('k3ncrypt-identity-kit')).toBe(false);
        expect(backupFileName('history', at).startsWith('k3ncrypt-history-')).toBe(false);
    });
});
