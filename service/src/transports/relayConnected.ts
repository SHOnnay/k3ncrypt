/** K3-109: tells the app that a relay connection was made or made again. Carries nothing about the room or the contact. */
const listeners = new Set<() => void>();

export const onRelayConnected = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

export const relayConnected = (): void => {
    for (const listener of [...listeners]) try { listener(); } catch { /* never the connection's problem */ }
};
