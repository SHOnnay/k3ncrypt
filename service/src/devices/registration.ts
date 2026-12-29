import type { ApiError } from '../api/client';
import type { SecureStorage } from '../core/contracts';
import { adoptApprovedAccountBinding, loadAccountBinding, type LocalAccountBinding } from '../identity/accountBinding';
import { AsyncMutex } from '../utils/asyncMutex';
import { bootstrapFirstDevice, type BootstrapResult } from './bootstrap';
import { createDeviceEntry } from './deviceIdentity';
import { createDeviceList } from './deviceList';
import { DeviceProofClient } from './deviceProofClient';
import type { SecureStorageDeviceLifecyclePersistence } from './runtime';
import type { ControlEventSigner } from './trustProtocol';

/** The relay knows this device id under an account name this browser never received, or keeps refusing it. Nothing local is changed. */
export class DeviceRegistrationUnconfirmedError extends Error {
    constructor() {
        super('K3NCRYPT could not finish registering this browser. Your keys and chats are still saved here. Check the device clock, then try again.');
        this.name = 'DeviceRegistrationUnconfirmedError';
    }
}

const fallbackLock = new AsyncMutex();
/** One registration at a time in the whole browser: the account belongs to the vault, not to a room. */
const withRegistrationLock = <T>(operation: () => Promise<T>): Promise<T> => {
    const locks = (globalThis as { navigator?: { locks?: { request: (name: string, callback: () => Promise<T>) => Promise<T> } } }).navigator?.locks;
    return locks ? locks.request('k3ncrypt-device-registration', operation) : fallbackLock.runExclusive(operation);
};

/**
 * Returns the account binding of a device that the relay knows, registering it first if needed.
 *
 * The binding is saved before the relay is asked, so that every attempt uses the same device id. It is therefore no
 * evidence of registration. The device list is: the relay's first epoch is 1, so an `account-` scope with no list, or
 * with one at epoch 0, was never confirmed. A registered browser is recognised from its own records, without a request.
 */
export const ensureDeviceRegistered = async (storage: SecureStorage, lifecycle: SecureStorageDeviceLifecyclePersistence, identityReference: string,
    signer: ControlEventSigner, verificationKey: () => Promise<string>): Promise<LocalAccountBinding> => {
    const savedBefore = Boolean(await storage.read('device-account-binding', 'local'));
    const legacy = savedBefore ? undefined : await lifecycle.read(identityReference);
    const confirmed = async (binding: LocalAccountBinding): Promise<boolean> => {
        // Recovery and older scopes have their own rules and may be at epoch 0.
        if (!binding.userScope.startsWith('account-')) return !legacy;
        return ((await lifecycle.read(binding.userScope))?.list.epoch ?? 0) > 0;
    };
    const saved = await loadAccountBinding(storage, identityReference, legacy);
    if (await confirmed(saved)) return saved;

    return withRegistrationLock(async () => {
        const binding = await loadAccountBinding(storage, identityReference);
        if (await confirmed(binding)) return binding;
        const confirm = async (userScope: string, epoch: number): Promise<LocalAccountBinding> => {
            const adopted = await adoptApprovedAccountBinding(storage, identityReference, userScope, binding.deviceId);
            await lifecycle.initialize(userScope, createDeviceList({ version: 1, identityReference: userScope, epoch, previousCommitment: null,
                devices: [createDeviceEntry({ deviceId: binding.deviceId, publicIdentityReference: identityReference, algorithm: 'Olm-Curve25519+Ed25519', state: 'active', createdAt: Date.now() })] }), true);
            return adopted;
        };
        // A stop between saving the relay's account name and the device list: only the relay can tell, and only for the right name.
        if (savedBefore && await relayKnows(signer, binding)) return confirm(binding.userScope, 1);
        let result: BootstrapResult;
        try {
            result = await bootstrapFirstDevice(signer, { deviceId: binding.deviceId, deviceIdentityReference: identityReference, verificationKey: await verificationKey(), fingerprint: identityReference });
        } catch (error) {
            if ((error as ApiError)?.status !== 403) throw error;
            // Without Web Locks another tab may have registered this same device in the meantime.
            const winner = await loadAccountBinding(storage, identityReference);
            if (await confirmed(winner)) return winner;
            throw savedBefore ? new DeviceRegistrationUnconfirmedError() : error;
        }
        if (result.deviceId !== binding.deviceId || result.deviceIdentityReference !== identityReference || !Number.isSafeInteger(result.trustEpoch) || result.trustEpoch < 1) throw new Error('Device registration answer rejected.');
        return confirm(result.accountIdentityReference, result.trustEpoch);
    });
};

/** A proof is issued only to an active device that names its own account and epoch. The proof itself is not used. */
const relayKnows = async (signer: ControlEventSigner, binding: LocalAccountBinding): Promise<boolean> => {
    const proofs = new DeviceProofClient(signer, async () => ({ accountIdentityReference: binding.userScope, deviceId: binding.deviceId, deviceIdentityReference: binding.identityReference, epoch: 1 }));
    try { await proofs.acquire('device-control'); return true; }
    catch (error) { if ((error as ApiError)?.status === 403) return false; throw error; }
};
