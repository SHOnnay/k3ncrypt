/**
 * How many proxies stand in front of the relay (`K3NCRYPT_PROXY_HOPS`, 1 to 10, default 1). The visitor's address is that many
 * entries from the end of X-Forwarded-For; the `proxy_shape` log line shows the right number as `clientFromEnd`. Too low: all
 * visitors share one limit. Too high: a visitor can choose the address the limits see.
 */
export const proxyHops = (env: NodeJS.ProcessEnv = process.env): number => {
  const value = Number(env.K3NCRYPT_PROXY_HOPS ?? 1);
  return Number.isInteger(value) && value >= 1 && value <= 10 ? value : 1;
};
