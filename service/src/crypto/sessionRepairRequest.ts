/**
 * K3-308 (ADR 0010, accepted 2026-12-06): the signed session repair request.
 *
 * The requester signs a short statement with its identity Ed25519 key (the key the contact checked). The relay
 * forwards it unchanged as `authenticatedRequest: { canonicalUnsignedJson, signature }`. The receiver honours it only
 * when every rule below holds; replay (nonce) and the hourly limit are checked by the caller, in the same transaction
 * as the session change.
 *
 * The signed text has one fixed field order and no whitespace (the same bytes as Android's `CanonicalJson.objectOf`).
 * Every string is limited to UUID / base64url characters, so no JSON escaping is ever involved. The reader re-builds
 * the text from the parsed fields and requires byte equality: a signature has exactly one reading.
 */
export const REPAIR_REQUEST_PURPOSE = 'k3ncrypt:session-repair-request:v1';
export const REPAIR_REQUEST_MAX_LIFETIME_MS = 5 * 60_000;
export const REPAIR_REQUEST_CLOCK_SKEW_MS = 5 * 60_000;

export interface RepairRequestFields {
    readonly roomId: string;
    readonly requesterRoutingId: string;
    readonly targetRoutingId: string;
    readonly requesterIdentityReference: string;
    /** 128-bit random, base64url without padding (22 characters). */
    readonly nonce: string;
    readonly createdAt: number;
    readonly expiresAt: number;
}

export interface AuthenticatedRepairRequest {
    readonly canonicalUnsignedJson: string;
    readonly signature: string;
}

export interface RepairRequestContext {
    readonly roomId: string;
    /** This device's routing id in the room (the request's target). */
    readonly localRoutingId: string;
    /** The contact's routing id in the room (the requester). */
    readonly contactRoutingId: string;
    /** The pinned identity reference (fingerprint) of the checked contact. */
    readonly contactIdentityReference: string;
    /** The pinned Ed25519 identity key of the contact, base64url or base64. */
    readonly contactEd25519: string;
    readonly contactCheckedAndUnchanged: boolean;
}

export type RepairRequestIgnoredReason = 'unauthenticated' | 'bad_signature' | 'key_changed' | 'wrong_room' | 'expired' | 'unchecked';
export type RepairRequestVerdict =
    | { readonly accepted: true; readonly nonce: string; readonly expiresAt: number }
    | { readonly accepted: false; readonly reason: RepairRequestIgnoredReason };

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The identity fingerprint as shown to people (same form as ROOM-MESSAGE-V1); spaces need no JSON escaping. */
const IDENTITY_REFERENCE = /^K3 (?:[A-Z0-9_-]{4} ){10}[A-Z0-9_-]{3}$/;
const NONCE = /^[A-Za-z0-9_-]{22}$/;
const SIGNATURE = /^[A-Za-z0-9_+/-]{40,128}={0,2}$/;
const FIELD_ORDER = ['version', 'purpose', 'roomId', 'requesterRoutingId', 'targetRoutingId', 'requesterIdentityReference', 'nonce', 'createdAt', 'expiresAt'] as const;

const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The exact text that is signed. Throws when a field is outside its allowed characters or range. */
export const canonicalRepairRequest = (fields: RepairRequestFields): string => {
    for (const id of [fields.roomId, fields.requesterRoutingId, fields.targetRoutingId]) {
        if (!ID.test(id)) throw new Error('Invalid session repair request field.');
    }
    if (!IDENTITY_REFERENCE.test(fields.requesterIdentityReference)) throw new Error('Invalid session repair request field.');
    if (!NONCE.test(fields.nonce) || !validTime(fields.createdAt) || !validTime(fields.expiresAt)) throw new Error('Invalid session repair request field.');
    // Insertion order is the fixed field order; JSON.stringify adds no whitespace and, for these characters, no escapes.
    return JSON.stringify({
        version: 1, purpose: REPAIR_REQUEST_PURPOSE, roomId: fields.roomId, requesterRoutingId: fields.requesterRoutingId,
        targetRoutingId: fields.targetRoutingId, requesterIdentityReference: fields.requesterIdentityReference,
        nonce: fields.nonce, createdAt: fields.createdAt, expiresAt: fields.expiresAt,
    });
};

/** The fields of a well-formed, canonical request text, or undefined. Says nothing about the signature. */
export const parseRepairRequest = (text: string): RepairRequestFields | undefined => {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return undefined; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const body = value as Record<string, unknown>;
    if (Object.keys(body).join('\0') !== FIELD_ORDER.join('\0') || body.version !== 1 || body.purpose !== REPAIR_REQUEST_PURPOSE) return undefined;
    const { roomId, requesterRoutingId, targetRoutingId, requesterIdentityReference, nonce, createdAt, expiresAt } = body;
    if (typeof roomId !== 'string' || typeof requesterRoutingId !== 'string' || typeof targetRoutingId !== 'string' ||
        typeof requesterIdentityReference !== 'string' || typeof nonce !== 'string' || !validTime(createdAt) || !validTime(expiresAt)) return undefined;
    const fields: RepairRequestFields = { roomId, requesterRoutingId, targetRoutingId, requesterIdentityReference, nonce, createdAt, expiresAt };
    try { return canonicalRepairRequest(fields) === text ? fields : undefined; } catch { return undefined; }
};

const base64UrlBytes = (value: string): Uint8Array => {
    const normal = value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

const ed25519Verifies = async (publicKey: string, signature: string, text: string): Promise<boolean> => {
    try {
        const keyBytes = base64UrlBytes(publicKey);
        const signatureBytes = base64UrlBytes(signature);
        if (keyBytes.length !== 32 || signatureBytes.length !== 64) return false;
        const key = await globalThis.crypto.subtle.importKey('raw', keyBytes.slice().buffer as ArrayBuffer, { name: 'Ed25519' }, false, ['verify']);
        return await globalThis.crypto.subtle.verify('Ed25519', key, signatureBytes.slice().buffer as ArrayBuffer, new TextEncoder().encode(text).buffer as ArrayBuffer);
    } catch { return false; }
};

/**
 * ADR 0010 receiver rules 1–3. Order: shape (unauthenticated), contact checked (unchecked), claimed identity equals
 * the pinned one (key_changed: the identity-change check, never repair), signature over the exact text with the pinned
 * key (bad_signature), room and routes (wrong_room), time window with clock skew (expired).
 */
export const verifyRepairRequest = async (request: unknown, context: RepairRequestContext, now: number): Promise<RepairRequestVerdict> => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return { accepted: false, reason: 'unauthenticated' };
    // Exactly the two fields, as the relay forwards them and Android checks.
    if (Object.keys(request).length !== 2) return { accepted: false, reason: 'unauthenticated' };
    const { canonicalUnsignedJson, signature } = request as Record<string, unknown>;
    if (typeof canonicalUnsignedJson !== 'string' || typeof signature !== 'string' || !SIGNATURE.test(signature)) return { accepted: false, reason: 'unauthenticated' };
    const fields = parseRepairRequest(canonicalUnsignedJson);
    if (!fields) return { accepted: false, reason: 'unauthenticated' };
    if (!context.contactCheckedAndUnchanged) return { accepted: false, reason: 'unchecked' };
    if (fields.requesterIdentityReference !== context.contactIdentityReference) return { accepted: false, reason: 'key_changed' };
    if (!await ed25519Verifies(context.contactEd25519, signature, canonicalUnsignedJson)) return { accepted: false, reason: 'bad_signature' };
    if (fields.roomId !== context.roomId || fields.targetRoutingId !== context.localRoutingId || fields.requesterRoutingId !== context.contactRoutingId) {
        return { accepted: false, reason: 'wrong_room' };
    }
    const lifetime = fields.expiresAt - fields.createdAt;
    if (lifetime < 0 || lifetime > REPAIR_REQUEST_MAX_LIFETIME_MS ||
        now < fields.createdAt - REPAIR_REQUEST_CLOCK_SKEW_MS || now > fields.expiresAt + REPAIR_REQUEST_CLOCK_SKEW_MS) {
        return { accepted: false, reason: 'expired' };
    }
    return { accepted: true, nonce: fields.nonce, expiresAt: fields.expiresAt };
};
