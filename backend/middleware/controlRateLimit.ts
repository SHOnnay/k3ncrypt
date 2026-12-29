import type { NextFunction, Request, Response } from 'express';

import { addressKey } from '../security/addressKey';
import { HttpRateLimiter } from './httpRateLimiter';

export const createControlRateLimit = (capacity = 20, refillPerSecond = 0.25) => {
  const limiter = new HttpRateLimiter(capacity, refillPerSecond);
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = `${addressKey(req.ip)}:control:${req.route?.path ?? "unmatched"}`;
    if (!limiter.consume(key)) {
      if (refillPerSecond > 0) res.set('Retry-After', String(Math.ceil(1 / refillPerSecond)));
      res.status(429).send({ error: 'Rate limit exceeded' });
      return;
    }
    next();
  };
};

/** Bounds room creation, presence lookup, status, and destructive operations per client address. */
export const controlRateLimit = createControlRateLimit();
