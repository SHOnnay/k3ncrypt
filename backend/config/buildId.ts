import { readFileSync } from 'fs';
import path from 'path';

/** `npm run build:backend` writes dist/build-id.json next to the compiled relay; a development relay has none. */
const BUILD_ID_FILE = path.resolve(__dirname, '../../build-id.json');

/** K3-109: the commit this relay was built from (12 characters), or undefined when it is not known. */
export const readRelayBuildId = (file = BUILD_ID_FILE): string | undefined => {
  try {
    const buildId = (JSON.parse(readFileSync(file, 'utf8')) as { buildId?: unknown } | null)?.buildId;
    return typeof buildId === 'string' && /^[0-9a-f]{12}$/.test(buildId) ? buildId : undefined;
  } catch { return undefined; }
};
