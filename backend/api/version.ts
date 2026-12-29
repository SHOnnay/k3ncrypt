import express from 'express';
import release from '../config/androidRelease.json';
import { readRelayBuildId } from '../config/buildId';

/** Android update channel. Public, static, and nothing about the caller is read or logged. */
export type AndroidReleaseInfo = { latest: { versionCode: number; versionName: string }; minimum: { versionCode: number }; downloadUrl: string; sha256: string };

export const androidReleaseInfo = (value: unknown = release): AndroidReleaseInfo => {
  const info = value as AndroidReleaseInfo;
  if (!Number.isSafeInteger(info?.latest?.versionCode) || typeof info.latest.versionName !== 'string' || !Number.isSafeInteger(info?.minimum?.versionCode) ||
      info.minimum.versionCode > info.latest.versionCode || !/^https:\/\/github\.com\/SHOnnay\/k3ncrypt\/releases\//.test(info.downloadUrl) ||
      !/^([0-9a-f]{64}|pending)$/.test(info.sha256)) throw new Error('Invalid Android release info.');
  return { latest: { versionCode: info.latest.versionCode, versionName: info.latest.versionName }, minimum: { versionCode: info.minimum.versionCode }, downloadUrl: info.downloadUrl, sha256: info.sha256 };
};

/** K3-109: `buildId` is added last and only when known, for web tabs. Android ignores fields it does not know. */
export const createVersionRouter = (buildId?: string): express.Router => {
  const router = express.Router();
  router.get('/', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ ...androidReleaseInfo(), ...(buildId ? { buildId } : {}) });
  });
  return router;
};
export default createVersionRouter(readRelayBuildId());
