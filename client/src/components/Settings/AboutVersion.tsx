import React, { useEffect, useState } from 'react';
import { fetchBundleHash, ownBuildId } from '../../config/buildInfo';
import type { BundleHashInfo } from '../../product/staleTab';

/** K3-703 (free part): this build and the published hash of the bundle, with its honest limit. */
export const AboutVersion: React.FC<{ initial?: BundleHashInfo; ownId?: string }> = ({ initial, ownId = ownBuildId() }) => {
  const [hash, setHash] = useState(initial);
  useEffect(() => {
    let live = true;
    void fetchBundleHash().then((value) => { if (live) setHash(value); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  // After an update the server publishes the hash of its new version, which is not the one running in this tab.
  const other = hash && ownId && hash.buildId !== ownId;
  return <>
    <h4>This version</h4>
    <dl className="security-numbers">
      <div><dt>Build</dt><dd><code className="verification-code">{ownId ?? 'Not known'}</code></dd></div>
      <div><dt>SHA-256 of the published web app</dt><dd><code className="verification-code">{other ? 'The server has another version now. Reload the page to see this.' : hash?.sha256 ?? 'Not available'}</code></dd></div>
    </dl>
    <p>You can compare this number with one made from the public source code of the same build, to notice a mistake in what was published. The server that sends you this page also sends this number, so it proves nothing against a dishonest server.</p>
  </>;
};
