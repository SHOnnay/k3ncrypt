import { PendingCheck } from './pendingCheck';

const A = 'room-a'; const B = 'room-b';
describe('pending Check again', () => {
  it('opens the check panel when the requested chat lands in time', () => {
    const check = new PendingCheck(); check.request(A, 0); check.opening(A);
    expect(check.landed(A, 1_000)).toBe(true);
    expect(check.waiting).toBe(false);
  });
  it('is forgotten when another open begins', () => {
    const check = new PendingCheck(); check.request(A, 0); check.opening(B);
    expect(check.landed(A, 10)).toBe(false);
  });
  it('is forgotten when a different chat lands', () => {
    const check = new PendingCheck(); check.request(A, 0);
    expect(check.landed(B, 10)).toBe(false);
    expect(check.landed(A, 20)).toBe(false);
  });
  it('is forgotten on lock and after 15 seconds', () => {
    const locked = new PendingCheck(); locked.request(A, 0); locked.clear();
    expect(locked.landed(A, 10)).toBe(false);
    const late = new PendingCheck(); late.request(A, 0);
    expect(late.landed(A, 15_001)).toBe(false);
  });
});
