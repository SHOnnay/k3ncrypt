import { createHmac, randomBytes } from 'crypto';
import { isIPv4, isIPv6 } from 'net';

/** New for every process and never stored: a heap dump of the limiters does not list client addresses in the clear. */
const salt = randomBytes(32);

/** Map key for a client address. The full 256-bit digest is kept, so two addresses never share one budget. */
export const addressKey = (address: string | undefined): string => createHmac('sha256', salt).update(String(address)).digest('base64url');

/**
 * The part of a client address that one home shares. An IPv6 customer owns a whole prefix and can use a new address for
 * every request, so IPv6 is cut to its /56. An IPv4-mapped address is that IPv4 address.
 */
export const addressPrefix = (address: string | undefined): string => {
  const bare = (address ?? '').split('%')[0];
  if (isIPv4(bare)) return bare;
  if (!isIPv6(bare)) return 'unknown';
  // The URL parser writes every spelling of one address the same way: lower case, no dotted tail.
  const [head, tail] = new URL(`http://[${bare}]`).hostname.slice(1, -1).split('::').map((part) => part.split(':').filter(Boolean));
  const groups = [...head, ...Array<string>(8 - head.length - (tail?.length ?? 0)).fill('0'), ...(tail ?? [])].map((group) => parseInt(group, 16));
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  return `${[...groups.slice(0, 3), groups[3] & 0xff00].map((group) => group.toString(16)).join(':')}::/56`;
};
