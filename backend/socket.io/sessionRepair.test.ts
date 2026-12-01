import { RELAY_REPAIR_MAX_PER_HOUR, SessionRepairLimiter } from './sessionRepair';

describe('session repair forwarding limit', () => {
  it('forwards at most RELAY_REPAIR_MAX_PER_HOUR per sender per room per hour, independently per room and sender', () => {
    let now = 1_000_000;
    const limiter = new SessionRepairLimiter(() => now);
    for (let i = 0; i < RELAY_REPAIR_MAX_PER_HOUR; i += 1) expect(limiter.allow('room-a', 'alice')).toBe(true);
    expect(limiter.allow('room-a', 'alice')).toBe(false);
    expect(limiter.allow('room-a', 'bob')).toBe(true);
    expect(limiter.allow('room-b', 'alice')).toBe(true);
    now += 60 * 60_000;
    expect(limiter.allow('room-a', 'alice')).toBe(true);
  });
});

it('prunes pairs older than an hour instead of refusing new senders once full', () => {
  let now = 1_000_000;
  const limiter = new SessionRepairLimiter(() => now);
  for (let i = 0; i < 10_000; i += 1) expect(limiter.allow(`room-${i}`, 'sender')).toBe(true);
  expect(limiter.allow('room-new', 'sender')).toBe(false);
  now += 60 * 60_000 + 1;
  expect(limiter.allow('room-new', 'sender')).toBe(true);
});
