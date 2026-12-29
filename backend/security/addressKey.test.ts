import { createServer } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';
import { io as connect } from 'socket.io-client';
import { apiRateLimit } from '../middleware/apiRateLimit';
import { createControlRateLimit } from '../middleware/controlRateLimit';
import { initSocket } from '../socket.io';
import { addressKey } from './addressKey';

// K3-802: no in-memory limiter may hold a readable client address.
const mapKeys = (): string[] => {
  const keys: string[] = []; const set = Map.prototype.set;
  jest.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (typeof key === 'string') keys.push(key);
    return set.call(this, key, value);
  });
  return keys;
};
afterEach(() => { jest.restoreAllMocks(); });

it('is stable inside one process, distinct per address, and does not show the address', () => {
  expect(addressKey('192.0.2.1')).toBe(addressKey('192.0.2.1'));
  expect(addressKey('192.0.2.1')).not.toBe(addressKey('192.0.2.2'));
  expect(addressKey('192.0.2.1')).not.toContain('192.0.2.1');
  expect(addressKey(undefined)).toBe(addressKey(undefined));
});

it('uses a new salt in every process', () => {
  const other = jest.requireActual<typeof import('./addressKey')>('./addressKey');
  let fresh!: typeof other;
  jest.isolateModules(() => { fresh = require('./addressKey'); });
  expect(fresh.addressKey('192.0.2.1')).not.toBe(other.addressKey('192.0.2.1'));
});

it('the HTTP limiters keep separate budgets per address without storing the address', async () => {
  const app = express(); app.set('trust proxy', 1); app.use(apiRateLimit);
  app.get('/status', createControlRateLimit(2, 0), (_req, res) => res.sendStatus(200));
  const get = (ip: string) => request(app).get('/status').set('X-Forwarded-For', ip).then((response) => response.status);
  const keys = mapKeys();
  expect([await get('192.0.2.7'), await get('192.0.2.7'), await get('192.0.2.7'), await get('192.0.2.8')]).toEqual([200, 200, 429, 200]);
  expect(keys.some((key) => key.endsWith(':api'))).toBe(true);
  expect(keys.some((key) => key.endsWith(':control:/status'))).toBe(true);
  expect(keys.filter((key) => key.includes('192.0.2.'))).toEqual([]);
});

it('the concurrent-socket counter does not store the address', async () => {
  process.env.K3NCRYPT_ALLOWED_ORIGINS = 'http://127.0.0.1';
  const http = createServer(); const relay = initSocket(http);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const keys = mapKeys();
  const socket = connect(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, { transports: ['websocket'], forceNew: true, reconnection: false });
  try {
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    expect(keys).toContain(addressKey('127.0.0.1'));
    expect(keys.filter((key) => /^(::ffff:)?127\.0\.0\.1$/.test(key))).toEqual([]);
  } finally { socket.disconnect(); await new Promise<void>((resolve) => relay.close(() => resolve())); }
});
