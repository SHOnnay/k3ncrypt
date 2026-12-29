import { createHmac, randomBytes } from 'crypto';

/** New for every process and never stored: a heap dump of the limiters does not list client addresses in the clear. */
const salt = randomBytes(32);

/** Map key for a client address. The full 256-bit digest is kept, so two addresses never share one budget. */
export const addressKey = (address: string | undefined): string => createHmac('sha256', salt).update(String(address)).digest('base64url');
