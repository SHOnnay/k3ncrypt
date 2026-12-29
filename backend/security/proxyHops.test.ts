import express from 'express';
import request from 'supertest';
import type { IncomingMessage } from 'http';
import { proxyHops } from './proxyHops';
import { clientAddress } from '../socket.io/socketLimits';

describe('proxy hops', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('defaults to one and refuses nonsense', () => {
    expect(proxyHops({})).toBe(1); expect(proxyHops({ K3NCRYPT_PROXY_HOPS: '3' })).toBe(3);
    for (const bad of ['0', '-1', '11', '1.5', 'x', '']) expect(proxyHops({ K3NCRYPT_PROXY_HOPS: bad })).toBe(1);
  });

  it.each([
    ['1', '198.51.100.7, 10.0.0.1, 10.0.0.2', '10.0.0.2'],
    ['3', '198.51.100.7, 10.0.0.1, 10.0.0.2', '198.51.100.7'],
    ['3', '203.0.113.9, 198.51.100.7, 10.0.0.1, 10.0.0.2', '198.51.100.7'], // the first entry was made up by the visitor
    ['3', '198.51.100.7', '198.51.100.7'],
  ])('HTTP and sockets see the same visitor (hops %s, %s)', async (hops, forwarded, expected) => {
    process.env.K3NCRYPT_TRUST_PROXY = 'true'; process.env.K3NCRYPT_PROXY_HOPS = hops;
    expect(clientAddress({ headers: { 'x-forwarded-for': forwarded }, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage)).toBe(expected);
    const app = express(); app.set('trust proxy', proxyHops()); app.get('/', (req, res) => { res.json({ ip: req.ip }); });
    expect((await request(app).get('/').set('X-Forwarded-For', forwarded)).body.ip).toBe(expected);
  });
});
