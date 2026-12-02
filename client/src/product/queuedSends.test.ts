import { MAX_QUEUED_SENDS_PER_ROOM, QUEUED_SEND_FULL, QUEUED_SEND_MAX_AGE_MS, QueuedSends, isQueuedSendId, flushQueuedSends, queuedSendAllowed, type QueuedSend } from './queuedSends';

const pin = { contactId: 'contact-a', identityId: 'number-1' };
const saved = { remoteAddress: 'contact-a', remoteIdentityCommitment: 'number-1' };
const unchanged = { contactId: 'contact-a', identityId: 'number-1', changeStatus: 'unchanged' };
const ids = () => { let next = 0; return () => `q${++next}`; };

const hooks = (overrides: Partial<Parameters<typeof flushQueuedSends>[2]> & { sent?: QueuedSend[]; refusedList?: QueuedSend[] } = {}) => {
  const sent = overrides.sent ?? [];
  const refusedList = overrides.refusedList ?? [];
  return {
    sent, refusedList,
    hooks: {
      ready: overrides.ready ?? (() => true),
      allowed: overrides.allowed ?? (async () => true),
      send: overrides.send ?? (async (entry: QueuedSend) => { sent.push(entry); }),
      refused: overrides.refused ?? ((entry: QueuedSend) => { refusedList.push(entry); }),
    },
  };
};

describe('send before the chat has joined (web gap 5, Android K3-202)', () => {
  it('queues while joining, then sends exactly once when the room is joined', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'hello', pin);
    let joined = false;
    const run = hooks({ ready: () => joined });
    expect(await flushQueuedSends(queue, 'room-a', run.hooks)).toBe(0);
    expect(run.sent).toHaveLength(0);
    expect(queue.size('room-a')).toBe(1);
    joined = true;
    expect(await flushQueuedSends(queue, 'room-a', run.hooks)).toBe(1);
    expect(run.sent.map((entry) => entry.text)).toEqual(['hello']);
    expect(await flushQueuedSends(queue, 'room-a', run.hooks)).toBe(0);
    expect(run.sent).toHaveLength(1);
    expect(queue.busy('room-a')).toBe(false);
  });

  it('is not sent twice when a reconnect fires while the first flush is still sending', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'once', pin);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sent: QueuedSend[] = [];
    const run = hooks({ sent, send: async (entry) => { sent.push(entry); await gate; } });
    const first = flushQueuedSends(queue, 'room-a', run.hooks);
    const reconnect = flushQueuedSends(queue, 'room-a', run.hooks);
    expect(await reconnect).toBe(0);
    expect(queue.busy('room-a')).toBe(true);
    release();
    expect(await first).toBe(1);
    expect(await flushQueuedSends(queue, 'room-a', run.hooks)).toBe(0);
    expect(sent.map((entry) => entry.text)).toEqual(['once']);
  });

  it('a failed send is not queued again (the normal failed message and Retry take over)', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'fails', pin);
    const run = hooks({ send: async () => { throw new Error('relay down'); } });
    expect(await flushQueuedSends(queue, 'room-a', run.hooks)).toBe(1);
    expect(queue.size('room-a')).toBe(0);
  });

  it('keeps order, including texts queued while the flush is running', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'one', pin);
    queue.enqueue('room-a', 'two', pin);
    const sent: QueuedSend[] = [];
    const run = hooks({ sent, send: async (entry) => {
      sent.push(entry);
      if (entry.text === 'one') queue.enqueue('room-a', 'three', pin);
    } });
    await flushQueuedSends(queue, 'room-a', run.hooks);
    expect(sent.map((entry) => entry.text)).toEqual(['one', 'two', 'three']);
  });

  it('stops and keeps the rest in order when the room stops being ready mid-flush', async () => {
    const queue = new QueuedSends(ids());
    ['one', 'two', 'three'].forEach((text) => queue.enqueue('room-a', text, pin));
    let ready = true;
    const sent: QueuedSend[] = [];
    const run = hooks({ sent, ready: () => ready, send: async (entry) => { sent.push(entry); ready = false; } });
    await flushQueuedSends(queue, 'room-a', run.hooks);
    expect(sent.map((entry) => entry.text)).toEqual(['one']);
    ready = true;
    await flushQueuedSends(queue, 'room-a', { ...run.hooks, send: async (entry) => { sent.push(entry); } });
    expect(sent.map((entry) => entry.text)).toEqual(['one', 'two', 'three']);
  });

  it('never sends one room’s text through another room', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'for a', pin);
    queue.enqueue('room-b', 'for b', pin);
    const run = hooks();
    await flushQueuedSends(queue, 'room-b', run.hooks);
    expect(run.sent.map((entry) => [entry.roomId, entry.text])).toEqual([['room-b', 'for b']]);
    expect(queue.size('room-a')).toBe(1);
  });

  it('drops everything on lock and drops a removed chat’s texts', () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'a', pin);
    queue.enqueue('room-b', 'b', pin);
    expect(queue.retainRooms(new Set(['room-a']))).toEqual(new Map([['room-b', ['q2']]]));
    expect(queue.size()).toBe(1);
    expect(queue.dropAll()).toEqual(['q1']);
    expect(queue.size()).toBe(0);
  });

  it('is bounded per room', () => {
    const queue = new QueuedSends(ids());
    for (let index = 0; index < MAX_QUEUED_SENDS_PER_ROOM; index += 1) queue.enqueue('room-a', `m${index}`, pin);
    expect(() => queue.enqueue('room-a', 'one too many', pin)).toThrow(QUEUED_SEND_FULL);
    expect(() => queue.enqueue('room-b', 'other room', pin)).not.toThrow();
  });

  it('refuses after the contact’s security number changed and sends nothing', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'secret', pin);
    queue.enqueue('room-a', 'also', pin);
    const run = hooks({ allowed: async (entry) => queuedSendAllowed(entry.pin, { ...unchanged, identityId: 'number-2' }, saved) });
    await flushQueuedSends(queue, 'room-a', run.hooks);
    expect(run.sent).toHaveLength(0);
    expect(run.refusedList.map((entry) => entry.text)).toEqual(['secret', 'also']);
    expect(queue.size()).toBe(0);
  });

  it('a check that throws counts as refused', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'x', pin);
    const run = hooks({ allowed: async () => { throw new Error('storage'); } });
    await flushQueuedSends(queue, 'room-a', run.hooks);
    expect(run.sent).toHaveLength(0);
    expect(run.refusedList).toHaveLength(1);
  });

  it('identity check: same contact and number, unchanged, still saved', () => {
    expect(queuedSendAllowed(pin, unchanged, saved)).toBe(true);
    expect(queuedSendAllowed(pin, { ...unchanged, changeStatus: 'changed' }, saved)).toBe(false);
    expect(queuedSendAllowed(pin, { ...unchanged, identityId: 'number-2' }, saved)).toBe(false);
    expect(queuedSendAllowed(pin, { ...unchanged, contactId: 'contact-b' }, saved)).toBe(false);
    expect(queuedSendAllowed(pin, unchanged, { ...saved, remoteIdentityCommitment: 'number-2' })).toBe(false);
    expect(queuedSendAllowed(pin, unchanged, undefined)).toBe(false);
    expect(queuedSendAllowed(pin, undefined, saved)).toBe(false);
  });

  it('a refusal stops the flush: later texts are refused too, never sent ahead of it', async () => {
    const queue = new QueuedSends(ids());
    ['first', 'second', 'third'].forEach((text) => queue.enqueue('room-a', text, pin));
    const run = hooks({ allowed: async (entry) => entry.text !== 'first' });
    await flushQueuedSends(queue, 'room-a', run.hooks);
    expect(run.sent).toHaveLength(0);
    expect(run.refusedList.map((entry) => entry.text)).toEqual(['first', 'second', 'third']);
    expect(queue.size('room-a')).toBe(0);
  });

  it('a text that waited too long is not sent late; it becomes Not sent', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'old', pin, 1_000);
    queue.enqueue('room-a', 'newer', pin, 1_000 + QUEUED_SEND_MAX_AGE_MS);
    const allowed = jest.fn(async () => true);
    const run = hooks({ allowed });
    await flushQueuedSends(queue, 'room-a', { ...run.hooks, now: () => 1_001 + QUEUED_SEND_MAX_AGE_MS });
    expect(allowed).not.toHaveBeenCalled();
    expect(run.sent).toHaveLength(0);
    expect(run.refusedList.map((entry) => entry.text)).toEqual(['old', 'newer']);
  });

  it('within the age limit it is sent', async () => {
    const queue = new QueuedSends(ids());
    queue.enqueue('room-a', 'fresh', pin, 1_000);
    const run = hooks();
    await flushQueuedSends(queue, 'room-a', { ...run.hooks, now: () => 1_000 + QUEUED_SEND_MAX_AGE_MS });
    expect(run.sent.map((entry) => entry.text)).toEqual(['fresh']);
  });

  it('takeAll empties one room in order; placeholder ids are recognisable and never look like real ids', () => {
    const queue = new QueuedSends();
    const one = queue.enqueue('room-a', 'one', pin);
    queue.enqueue('room-a', 'two', pin);
    queue.enqueue('room-b', 'b', pin);
    expect(isQueuedSendId(one.id)).toBe(true);
    expect(isQueuedSendId('3f2a7c1e-0000-4000-8000-000000000000')).toBe(false);
    expect(queue.takeAll('room-a').map((entry) => entry.text)).toEqual(['one', 'two']);
    expect(queue.size('room-a')).toBe(0);
    expect(queue.size('room-b')).toBe(1);
  });
});
