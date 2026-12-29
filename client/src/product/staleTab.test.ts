import { StaleTabWatch, bundleHashInfo, holdReloadNotice, relayBuildId, reloadNoticeHeld, validBuildId } from './staleTab';

const own = 'aaaaaaaaaaaa', next = 'bbbbbbbbbbbb', later = 'cccccccccccc';
const memory = (): Pick<Storage, 'getItem' | 'setItem'> => { const values = new Map<string, string>(); return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } }; };
const settle = async () => { for (let n = 0; n < 6; n += 1) await Promise.resolve(); };
const watch = (ids: Array<string | undefined | Error>, options: { ownId?: string; storage?: Pick<Storage, 'getItem' | 'setItem'> } = { ownId: own }) => {
  const fetchId = jest.fn(async () => { const value = ids.length > 1 ? ids.shift() : ids[0]; if (value instanceof Error) throw value; return value; });
  return { fetchId, tab: new StaleTabWatch({ storage: memory(), ...options, fetchId }) };
};
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

describe('K3-109 stale tab', () => {
  it('accepts only a 12-character id', () => {
    expect(validBuildId(own)).toBe(own);
    for (const bad of [undefined, null, '', 'unknown', 7, own.toUpperCase(), `${own}0`]) expect(validBuildId(bad)).toBeUndefined();
    expect(relayBuildId({ latest: {}, buildId: next })).toBe(next);
    for (const bad of [undefined, null, 'x', [], {}, { buildId: 'unknown' }]) expect(relayBuildId(bad)).toBeUndefined();
  });
  it('is stale only when both ids are known and differ', async () => {
    for (const [answer, expected] of [[own, false], [next, true], [undefined, false], [new Error('offline'), false]] as const) {
      const { tab } = watch([answer]); tab.check(); await settle(); expect(tab.stale()).toBe(expected);
    }
  });
  it('a build without an id never even asks', async () => {
    const { tab, fetchId } = watch([next], { ownId: undefined }); tab.check(); await settle();
    expect(fetchId).not.toHaveBeenCalled(); expect(tab.stale()).toBe(false);
  });
  it('goes quiet again when the relay is back on this version; a failed check changes nothing', async () => {
    const { tab } = watch([next, new Error('offline'), own]); const seen = jest.fn(); tab.subscribe(seen);
    tab.check(); await settle(); expect(tab.stale()).toBe(true); expect(seen).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10_000); tab.check(); await settle(); expect(tab.stale()).toBe(true);
    jest.advanceTimersByTime(10_000); tab.check(); await settle(); expect(tab.stale()).toBe(false); expect(seen).toHaveBeenCalledTimes(2);
  });
  it('many chats reconnecting together make one request, and one more later', async () => {
    const { tab, fetchId } = watch([own, next]);
    for (let n = 0; n < 20; n += 1) tab.check();
    await settle(); expect(fetchId).toHaveBeenCalledTimes(1);
    for (let n = 0; n < 20; n += 1) tab.check();
    jest.advanceTimersByTime(10_000); await settle();
    expect(fetchId).toHaveBeenCalledTimes(2); expect(tab.stale()).toBe(true);
  });
  it('no loop: when a reload brings the same old page back, the same notice stays away until the relay changes again', async () => {
    const storage = memory();
    const first = watch([next], { ownId: own, storage }).tab; first.check(); await settle(); expect(first.stale()).toBe(true); first.shown();
    const second = watch([next, later], { ownId: own, storage }).tab; second.check(); await settle(); expect(second.stale()).toBe(false);
    jest.advanceTimersByTime(10_000); second.check(); await settle(); expect(second.stale()).toBe(true);
  });
  it('a notice that was never on screen (a call, a draft) is still due after a reload', async () => {
    const storage = memory();
    const first = watch([next], { ownId: own, storage }).tab; first.check(); await settle();
    const second = watch([next], { ownId: own, storage }).tab; second.check(); await settle(); expect(second.stale()).toBe(true);
  });
  it('"Not now" lasts until the relay changes again, and works without session storage', async () => {
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    const { tab } = watch([next, next, later], { ownId: own, storage: broken });
    tab.check(); await settle(); tab.shown(); tab.dismiss(); expect(tab.stale()).toBe(false);
    jest.advanceTimersByTime(10_000); tab.check(); await settle(); expect(tab.stale()).toBe(false);
    jest.advanceTimersByTime(10_000); tab.check(); await settle(); expect(tab.stale()).toBe(true);
  });
  it('work holds the notice until every hold is released, each once', () => {
    const one = holdReloadNotice(), two = holdReloadNotice();
    one(); one(); expect(reloadNoticeHeld()).toBe(true); two(); expect(reloadNoticeHeld()).toBe(false);
  });
  it('reads the published hash strictly (an old relay answers with the web page)', () => {
    const sha256 = 'f'.repeat(64);
    expect(bundleHashInfo({ version: 1, buildId: own, sha256 })).toEqual({ buildId: own, sha256 });
    expect(bundleHashInfo({ version: 1, buildId: 'unknown', sha256 })).toEqual({ buildId: undefined, sha256 });
    for (const bad of [undefined, 'x', { version: 2, buildId: own, sha256 }, { version: 1, buildId: own, sha256: 'x' }]) expect(bundleHashInfo(bad)).toBeUndefined();
  });
});
