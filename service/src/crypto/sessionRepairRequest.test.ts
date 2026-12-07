import { readFileSync } from 'fs';
import { resolve } from 'path';
import { webcrypto } from 'crypto';
import { canonicalRepairRequest, verifyRepairRequest, type RepairRequestContext, type RepairRequestFields } from './sessionRepairRequest';

if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

const keyPair = async () => {
  const pair = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', pair.publicKey));
  return { pair, publicKey: b64u(raw) };
};
const sign = async (pair: CryptoKeyPair, text: string): Promise<string> =>
  b64u(new Uint8Array(await globalThis.crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(text))));

const now = 1_765_000_000_000;
const fields: RepairRequestFields = {
  roomId: '11111111-1111-4111-8111-111111111111', requesterRoutingId: '22222222-2222-4222-8222-222222222222',
  targetRoutingId: '33333333-3333-4333-8333-333333333333', requesterIdentityReference: 'K3 ABCD EFGH IJKL MNOP QRST UVWX YZ01 2345 6789 _-AB CDE',
  nonce: 'AAECAwQFBgcICQoLDA0ODw', createdAt: now, expiresAt: now + 5 * 60_000,
};
const context = (publicKey: string, overrides: Partial<RepairRequestContext> = {}): RepairRequestContext => ({
  roomId: fields.roomId, localRoutingId: fields.targetRoutingId, contactRoutingId: fields.requesterRoutingId,
  contactIdentityReference: fields.requesterIdentityReference, contactEd25519: publicKey, contactCheckedAndUnchanged: true, ...overrides,
});

describe('K3-308 signed session repair request (ADR 0010)', () => {
  it('serialises the fixed field order with no whitespace', () => {
    expect(canonicalRepairRequest(fields)).toBe('{"version":1,"purpose":"k3ncrypt:session-repair-request:v1","roomId":"11111111-1111-4111-8111-111111111111",'
      + '"requesterRoutingId":"22222222-2222-4222-8222-222222222222","targetRoutingId":"33333333-3333-4333-8333-333333333333",'
      + '"requesterIdentityReference":"K3 ABCD EFGH IJKL MNOP QRST UVWX YZ01 2345 6789 _-AB CDE","nonce":"AAECAwQFBgcICQoLDA0ODw","createdAt":1765000000000,"expiresAt":1765000300000}');
  });

  it('accepts a request signed by the pinned key of a checked contact for this room and device', async () => {
    const { pair, publicKey } = await keyPair();
    const text = canonicalRepairRequest(fields);
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(pair, text) }, context(publicKey), now + 1_000))
      .toEqual({ accepted: true, nonce: fields.nonce, expiresAt: fields.expiresAt });
    // Exactly the two fields, as Android checks: a validly signed request with an extra key is not accepted.
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(pair, text), extra: 'x' }, context(publicKey), now + 1_000))
      .toEqual({ accepted: false, reason: 'unauthenticated' });
  });

  it('ignores a missing or malformed request as unauthenticated', async () => {
    const { publicKey } = await keyPair();
    for (const request of [undefined, null, 'x', {}, { canonicalUnsignedJson: 1, signature: 'a' }, { canonicalUnsignedJson: '{', signature: 'a' }]) {
      expect(await verifyRepairRequest(request, context(publicKey), now)).toEqual({ accepted: false, reason: 'unauthenticated' });
    }
  });

  it('ignores a request whose signature does not match, or that was signed by another key', async () => {
    const { pair, publicKey } = await keyPair();
    const other = await keyPair();
    const text = canonicalRepairRequest(fields);
    const signature = await sign(pair, text);
    const tampered = text.replace('"createdAt":1765000000000', '"createdAt":1765000000001');
    expect(await verifyRepairRequest({ canonicalUnsignedJson: tampered, signature }, context(publicKey), now)).toEqual({ accepted: false, reason: 'bad_signature' });
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(other.pair, text) }, context(publicKey), now)).toEqual({ accepted: false, reason: 'bad_signature' });
  });

  it('ignores a request when the contact is not checked, before looking at the signature', async () => {
    const { pair, publicKey } = await keyPair();
    const text = canonicalRepairRequest(fields);
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(pair, text) }, context(publicKey, { contactCheckedAndUnchanged: false }), now))
      .toEqual({ accepted: false, reason: 'unchecked' });
  });

  it('sends a request carrying another identity reference to the key-change path, never to repair', async () => {
    const { pair, publicKey } = await keyPair();
    const text = canonicalRepairRequest({ ...fields, requesterIdentityReference: 'K3 ZYXW VUTS RQPO NMLK JIHG FEDC BA98 7654 3210 -_ZY XWV' });
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(pair, text) }, context(publicKey), now)).toEqual({ accepted: false, reason: 'key_changed' });
  });

  it.each([
    ['another room', { roomId: '44444444-4444-4444-8444-444444444444' }],
    ['another target device', { targetRoutingId: '44444444-4444-4444-8444-444444444444' }],
    ['another requester route', { requesterRoutingId: '44444444-4444-4444-8444-444444444444' }],
  ])('ignores a request for %s', async (_name, change) => {
    const { pair, publicKey } = await keyPair();
    const text = canonicalRepairRequest({ ...fields, ...change });
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(pair, text) }, context(publicKey), now)).toEqual({ accepted: false, reason: 'wrong_room' });
  });

  it.each([
    ['expired more than 5 minutes ago', fields, fields.expiresAt + 5 * 60_000 + 1],
    ['created more than 5 minutes in the future', fields, fields.createdAt - 5 * 60_000 - 1],
    ['valid for longer than 5 minutes', { ...fields, expiresAt: fields.createdAt + 5 * 60_000 + 1 }, now],
    ['ending before it starts', { ...fields, expiresAt: fields.createdAt - 1 }, now],
  ])('ignores a request %s', async (_name, value, at) => {
    const { pair, publicKey } = await keyPair();
    const text = canonicalRepairRequest(value);
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(pair, text) }, context(publicKey), at)).toEqual({ accepted: false, reason: 'expired' });
  });

  it('accepts within the clock skew allowance on both ends', async () => {
    const { pair, publicKey } = await keyPair();
    const text = canonicalRepairRequest(fields);
    const request = { canonicalUnsignedJson: text, signature: await sign(pair, text) };
    expect(await verifyRepairRequest(request, context(publicKey), fields.createdAt - 5 * 60_000)).toMatchObject({ accepted: true });
    expect(await verifyRepairRequest(request, context(publicKey), fields.expiresAt + 5 * 60_000)).toMatchObject({ accepted: true });
  });

  it.each([
    ['reordered fields', (t: string) => t.replace('{"version":1,"purpose":"k3ncrypt:session-repair-request:v1",', '{"purpose":"k3ncrypt:session-repair-request:v1","version":1,')],
    ['whitespace', (t: string) => t.replace('"version":1', '"version": 1')],
    ['an extra field', (t: string) => t.replace('}', ',"extra":"x"}')],
    ['another purpose', (t: string) => t.replace('session-repair-request:v1', 'device-proof:v1')],
    ['another version', (t: string) => t.replace('"version":1', '"version":2')],
    ['a short nonce', (t: string) => t.replace('AAECAwQFBgcICQoLDA0ODw', 'AAEC')],
    ['a non-integer time', (t: string) => t.replace('1765000000000', '1765000000000.5')],
    ['an escaped character', (t: string) => t.replace('"roomId":"1', '"roomId":"\\u0031')],
  ])('treats a signed text with %s as unauthenticated (only one reading of a signature)', async (_name, change) => {
    const { pair, publicKey } = await keyPair();
    const text = change(canonicalRepairRequest(fields));
    expect(await verifyRepairRequest({ canonicalUnsignedJson: text, signature: await sign(pair, text) }, context(publicKey), now)).toEqual({ accepted: false, reason: 'unauthenticated' });
  });

  it('refuses to build a request with characters outside the allowed sets', () => {
    expect(() => canonicalRepairRequest({ ...fields, roomId: 'room"x' })).toThrow();
    expect(() => canonicalRepairRequest({ ...fields, nonce: 'a/b' })).toThrow();
    // The identity reference is the fingerprint as shown to people, never another encoding.
    expect(() => canonicalRepairRequest({ ...fields, requesterIdentityReference: 'aWRlbnRpdHktcmVmZXJlbmNlLWZpeHR1cmU' })).toThrow();
    expect(() => canonicalRepairRequest({ ...fields, requesterIdentityReference: `${fields.requesterIdentityReference} ` })).toThrow();
  });
});

describe('shared fixture protocol-fixtures/v1/session-repair-request.json (Android reads the same file)', () => {
  const fixture = JSON.parse(readFileSync(resolve(__dirname, '../../../protocol-fixtures/v1/session-repair-request.json'), 'utf8'));
  const fixtureContext = (): RepairRequestContext => ({ ...fixture.context, contactEd25519: fixture.syntheticEd25519PublicKey });
  it('accepts the accepted case', async () => {
    expect(await verifyRepairRequest(fixture.accepted.request, fixtureContext(), fixture.now)).toEqual(fixture.accepted.expected);
  });
  for (const c of fixture.rejected as Array<{ name: string; request: unknown; reason: string }>) {
    it(`ignores ${c.name} with the fixture reason`, async () => {
      expect(await verifyRepairRequest(c.request, fixtureContext(), fixture.now)).toEqual({ accepted: false, reason: c.reason });
    });
  }
});
