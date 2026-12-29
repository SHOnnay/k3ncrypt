import { addressPrefix } from './addressKey';
import { SignupGate, SignupRefusedError, signupLimits, type SignupLimits } from './signupLimit';

const HOUR = 3_600_000; const DAY = 24 * HOUR;
const harness = (limits: Partial<SignupLimits> = {}, accounts: number[] = []) => {
  const state = { now: 10 * DAY, reads: 0 };
  const open = () => new SignupGate({ addressPerDay: 16, globalPerHour: 20, globalPerDay: 40, ...limits }, () => state.now);
  let gate = open();
  const recent = async (since: number) => { state.reads += 1; return accounts.filter((at) => at > since); };
  const signup = (key: string) => gate.run(key, recent, async () => { await Promise.resolve(); accounts.push(state.now); return 'created'; })
    .catch((error: unknown) => { if (error instanceof SignupRefusedError) return error.scope; throw error; });
  return { state, accounts, signup, recent, gate: () => gate, restart: () => { gate = open(); } };
};

describe('signup budget per address', () => {
  it('lets a family of six set up a phone and a browser each, with four reinstalls, in one evening', async () => {
    const { signup } = harness();
    for (let i = 0; i < 16; i += 1) expect(await signup('home')).toBe('created');
    expect(await signup('home')).toBe('address');
    expect(await signup('elsewhere')).toBe('created');
  });
  it('is a rolling 24 hours, and a refusal does not extend it', async () => {
    const { signup, state } = harness({ addressPerDay: 2 });
    await signup('home'); state.now += HOUR; await signup('home');
    state.now += 22 * HOUR; expect(await signup('home')).toBe('address');
    state.now += HOUR; expect(await signup('home')).toBe('created'); expect(await signup('home')).toBe('address');
  });
  it('holds under parallel requests, before the database is read', async () => {
    const { signup, accounts, state } = harness({ addressPerDay: 3 });
    const results = await Promise.all(Array.from({ length: 30 }, () => signup('home')));
    expect(results.filter((value) => value === 'created')).toHaveLength(3); expect(accounts).toHaveLength(3); expect(state.reads).toBe(3);
  });
  it('gives the slot back when the global budget refuses or the count fails, but not when creation fails half way', async () => {
    const full = harness({ addressPerDay: 1, globalPerHour: 1 }, [10 * DAY - HOUR + 1]);
    expect(await full.signup('home')).toBe('global'); full.state.now += 1; expect(await full.signup('home')).toBe('created');
    const { gate, recent, signup } = harness({ addressPerDay: 1 });
    await expect(gate().run('home', async () => { throw new Error('db'); }, async () => 'x')).rejects.toThrow('db');
    // Creation can fail after the account row is written, so a failure must not be a free signup.
    await expect(gate().run('home', recent, async () => { throw new Error('late'); })).rejects.toThrow('late');
    expect(await signup('home')).toBe('address');
  });
});

describe('global signup budget', () => {
  it('bounds rotating addresses per hour and per day', async () => {
    const { signup, state, accounts } = harness();
    for (let i = 0; i < 100; i += 1) await signup(`a-${i}`);
    expect(accounts).toHaveLength(20);
    state.now += HOUR; for (let i = 0; i < 100; i += 1) await signup(`b-${i}`);
    expect(accounts).toHaveLength(40);
    for (let hour = 0; hour < 22; hour += 1) { state.now += HOUR; expect(await signup(`c-${hour}`)).toBe('global'); }
    state.now += HOUR; expect(await signup('d')).toBe('created');
  });
  it('survives a restart because it is counted from the accounts themselves', async () => {
    const { signup, restart } = harness({ globalPerHour: 2 });
    await signup('a'); await signup('b'); restart(); expect(await signup('c')).toBe('global');
  });
  it('is never exceeded by parallel requests from many addresses', async () => {
    const { signup, accounts } = harness({ globalPerHour: 5 });
    await Promise.all(Array.from({ length: 50 }, (_, i) => signup(`a-${i}`)));
    expect(accounts).toHaveLength(5);
  });
  it('does not read the database again while it is known to be full', async () => {
    const { signup, state } = harness({ globalPerHour: 1 });
    await signup('a'); await signup('b'); const reads = state.reads;
    await signup('c'); expect(state.reads).toBe(reads);
    state.now += HOUR; expect(await signup('c')).toBe('created');
  });
  it('closes signup at 0', async () => { const { signup } = harness({ globalPerDay: 0 }); expect(await signup('a')).toBe('global'); expect(await signup('a')).toBe('global'); });
});

describe('signup settings', () => {
  it('uses safe defaults for missing or blank values', () => {
    const defaults = { addressPerDay: 16, globalPerHour: 20, globalPerDay: 40 };
    expect(signupLimits({})).toEqual(defaults);
    expect(signupLimits({ K3NCRYPT_SIGNUP_GLOBAL_PER_DAY: ' ' })).toEqual(defaults);
    expect(signupLimits({ K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '5', K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR: '0', K3NCRYPT_SIGNUP_GLOBAL_PER_DAY: '9' })).toEqual({ addressPerDay: 5, globalPerHour: 0, globalPerDay: 9 });
  });
  it.each(['-1', '1.5', 'off', '1e3', '2001', 'Infinity'])('refuses %s', (value) => {
    expect(() => signupLimits({ K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR: value })).toThrow('K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR');
  });
});

describe('address prefix', () => {
  it('keys IPv6 by its /56, however the address is written', () => {
    const home = addressPrefix('2001:db8:1:ab00::1');
    for (const same of ['2001:0DB8:0001:ab00:ffff:ffff:ffff:ffff', '2001:db8:1:abff::9', '2001:db8:1:ab12::1%en0']) expect(addressPrefix(same)).toBe(home);
    for (const other of ['2001:db8:1:ac00::1', '2001:db8:2:ab00::1', '::1', '1::']) expect(addressPrefix(other)).not.toBe(home);
  });
  it('treats an IPv4-mapped address as that IPv4 address and keeps IPv4 whole', () => {
    expect(addressPrefix('192.0.2.7')).toBe('192.0.2.7');
    for (const mapped of ['::ffff:192.0.2.7', '::FFFF:c000:207', '0:0:0:0:0:ffff:192.0.2.7']) expect(addressPrefix(mapped)).toBe('192.0.2.7');
    expect(addressPrefix('192.0.2.8')).not.toBe('192.0.2.7');
  });
  it('puts anything that is not an address in one shared bucket', () => {
    expect(addressPrefix(undefined)).toBe('unknown'); expect(addressPrefix('a')).toBe('unknown'); expect(addressPrefix('b')).toBe('unknown');
  });
});
