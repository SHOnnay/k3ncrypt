import type { EncryptedEnvelope } from '../core/contracts';

export type DeliveryPathKind = 'relay' | 'lan' | 'direct';

/** Capability declarations describe transport mechanics, never authorization or trust. */
export interface DeliveryPathCapabilities {
    readonly path: DeliveryPathKind;
    readonly encryptedEnvelopes: boolean;
    readonly messageDelivery: boolean;
    readonly offlineMailbox: boolean;
}

/** An adapter receives an already encrypted application envelope and no crypto/session state. */
export interface DeliveryPathAdapter {
    readonly capabilities: DeliveryPathCapabilities;
    submit(envelope: EncryptedEnvelope, recipientRoutingId?: string): Promise<DeliverySubmissionResult>;
}

/** Relay IDs remain attempt/mailbox correlation values, not stable envelope IDs or peer receipts. */
export interface DeliverySubmissionResult {
    readonly id?: string;
    readonly timestamp?: number;
    readonly terminalRejection?: true;
}

export interface PendingDeliveryEnvelope {
    readonly envelope: EncryptedEnvelope;
    relayId?: string;
    sentAt?: number;
    /** Resends after the relay already stored it (to recover a lost receipt); bounded, persisted with the outbox. */
    storedResends?: number;
}

export interface DeliveryRetryWork<T extends PendingDeliveryEnvelope> {
    readonly pending: T[];
    readonly recipientRoutingId?: string;
    readonly skip: (item: T) => boolean;
    /** Re-checks authority for this exact item immediately before it is submitted. */
    readonly beforeSubmit: (item: T) => Promise<void>;
    readonly persist: (pending: T[]) => Promise<void>;
    readonly onTerminalRejection?: (item: T) => void;
}
