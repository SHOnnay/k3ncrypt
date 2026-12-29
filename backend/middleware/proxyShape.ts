import type { RequestHandler } from 'express';
import type { IncomingHttpHeaders } from 'http';
import { operationalLog } from '../operations/logger';

export type ProxyShape = { entries: number; clientFromEnd: number };
/**
 * How many addresses X-Forwarded-For carries, and where the address that Cloudflare saw stands in it, counted from the end
 * (1 = last, 0 = no Cloudflare header or not in the list). Numbers only: no address leaves this function.
 */
export const proxyShape = (headers: IncomingHttpHeaders): ProxyShape => {
  const value = headers['x-forwarded-for']; const seen = headers['cf-connecting-ip'];
  const entries = (Array.isArray(value) ? value.join(',') : value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const at = typeof seen === 'string' ? entries.lastIndexOf(seen.trim()) : -1;
  return { entries: Math.min(entries.length, 20), clientFromEnd: at < 0 ? 0 : Math.min(entries.length - at, 20) };
};

const MAX_SHAPES = 5;
/**
 * The relay's limits per address trust `K3NCRYPT_PROXY_HOPS` proxies, which is right only if it equals `clientFromEnd`. If it is lower,
 * all clients behind the same proxy share one budget. Each distinct shape is logged once per process start, at most five.
 */
export const logProxyShape = (): RequestHandler => {
  const shapes = new Set<string>();
  return (req, _res, next) => {
    if (shapes.size < MAX_SHAPES) {
      const shape = proxyShape(req.headers); const name = `${shape.entries}/${shape.clientFromEnd}`;
      if (!shapes.has(name)) { shapes.add(name); operationalLog('info', 'proxy_shape', shape); }
    }
    next();
  };
};
