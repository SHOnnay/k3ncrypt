import { onRelayConnected, relayConnected } from './relayConnected';

it('tells every listener until it is removed; a failing listener never reaches the connection', () => {
    const first = jest.fn(() => { throw new Error('listener'); }), second = jest.fn();
    const stop = onRelayConnected(first); const stopSecond = onRelayConnected(second);
    expect(() => relayConnected()).not.toThrow();
    expect(second).toHaveBeenCalledTimes(1);
    stop(); stopSecond(); relayConnected();
    expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1);
});
