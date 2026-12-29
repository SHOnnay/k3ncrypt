import { getRuntimeConfig } from './runtimeConfig';
import { bundleHashInfo, relayBuildId, validBuildId, type BundleHashInfo } from '../product/staleTab';

/** The commit this bundle was built from (12 characters); undefined in a development build. */
export const ownBuildId = (): string | undefined => validBuildId(process.env.K3NCRYPT_BUILD_ID);

/** A small public GET: no cookie, no referrer, nothing about this device, never from a cache. */
const readJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000), cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error('Unexpected answer.');
  return response.json();
};

export const fetchRelayBuildId = async (): Promise<string | undefined> => relayBuildId(await readJson(`${getRuntimeConfig().baseUrl}/api/version`));
/** Served with the page itself, so always from the page's own address. */
export const fetchBundleHash = async (): Promise<BundleHashInfo | undefined> => bundleHashInfo(await readJson('/bundle-hash.json'));
