import express from 'express';
import request from 'supertest';
import { logProxyShape, proxyShape } from './proxyShape';

describe('proxy shape', () => {
  it('says where the client address stands, counted from the end', () => {
    expect(proxyShape({})).toEqual({ entries: 0, clientFromEnd: 0 });
    expect(proxyShape({ 'x-forwarded-for': '198.51.100.7' })).toEqual({ entries: 1, clientFromEnd: 0 });
    expect(proxyShape({ 'x-forwarded-for': '198.51.100.7', 'cf-connecting-ip': '198.51.100.7' })).toEqual({ entries: 1, clientFromEnd: 1 });
    expect(proxyShape({ 'x-forwarded-for': '203.0.113.1, 198.51.100.7, 10.0.0.1, 10.0.0.2', 'cf-connecting-ip': '198.51.100.7' })).toEqual({ entries: 4, clientFromEnd: 3 });
    // A client that puts its own address first cannot hide the entry its proxy added.
    expect(proxyShape({ 'x-forwarded-for': '198.51.100.7, 198.51.100.7, 10.0.0.1', 'cf-connecting-ip': '198.51.100.7' }).clientFromEnd).toBe(2);
    expect(proxyShape({ 'x-forwarded-for': Array(500).fill('x').join(',') }).entries).toBe(20);
  });

  it('logs each shape once, at most five, and never an address', async () => {
    const lines: string[] = []; const spy = jest.spyOn(console, 'info').mockImplementation((line: string) => { lines.push(line); });
    try {
      const app = express(); app.use(logProxyShape()); app.get('/', (_req, res) => { res.sendStatus(204); });
      for (let count = 1; count <= 8; count++) for (let again = 0; again < 2; again++) {
        await request(app).get('/').set('X-Forwarded-For', Array(count).fill('198.51.100.7').join(', ')).set('CF-Connecting-IP', '198.51.100.7').expect(204);
      }
    } finally { spy.mockRestore(); }
    expect(lines).toHaveLength(5);
    expect(JSON.parse(lines[1])).toMatchObject({ event: 'proxy_shape', entries: 2, clientFromEnd: 1 });
    expect(lines.join()).not.toContain('198.51');
  });
});
