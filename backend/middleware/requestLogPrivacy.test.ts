import express from 'express';
import request from 'supertest';
import app from '../../app';
import asyncHandler from './asyncHandler';
import { safeErrorHandler } from './safeErrorHandler';

// K3-802: a path can hold a room id, a routing address or a transfer id, so the log gets the route pattern only.
const ROOM = '3f1c2a9e-5b7d-4c11-8a42-0e6d9b7a1c55';
let lines: string[];
beforeEach(() => { lines = []; jest.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); }); });
afterEach(() => { jest.restoreAllMocks(); });
const logged = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

it('a malformed JSON body on an id-bearing URL logs "unmatched", never the path', async () => {
  await request(app).post(`/api/chat-link/${ROOM}/prekeys`).set('Content-Type', 'application/json').send('{"broken":').expect(500);
  expect(logged()).toEqual([expect.objectContaining({ event: 'request_failed', method: 'POST', route: 'unmatched', status: 500 })]);
  expect(lines.join('\n')).not.toContain(ROOM);
});

it('a failing matched route logs its pattern', async () => {
  const failing = express();
  failing.get('/rooms/:room', asyncHandler(async () => { throw new TypeError('synthetic'); }));
  failing.get('/sync/:room', () => { throw new TypeError('synthetic'); });
  failing.use(safeErrorHandler);
  await request(failing).get(`/rooms/${ROOM}`).expect(500);
  await request(failing).get(`/sync/${ROOM}`).expect(500);
  expect(logged().map((line) => line.route)).toEqual(['/rooms/:room', '/sync/:room']);
  expect(lines.join('\n')).not.toContain(ROOM);
});

it('an async handler that fails outside a route logs "unmatched"', async () => {
  const failing = express();
  failing.use(asyncHandler(async () => { throw new TypeError('synthetic'); }));
  await request(failing).get(`/rooms/${ROOM}`).expect(500);
  expect(logged().map((line) => line.route)).toEqual(['unmatched']);
  expect(lines.join('\n')).not.toContain(ROOM);
});
