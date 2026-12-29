import express from 'express';
import versionRouter, { androidReleaseInfo, createVersionRouter } from './version';
import release from '../config/androidRelease.json';
const request = require('supertest');

describe('Android update channel', () => {
  it('serves exactly latest, minimum, downloadUrl and sha256, cacheable, reading nothing about the caller', async () => {
    const app = express(); app.use('/api/version', versionRouter);
    const log = jest.spyOn(console, 'log'); const info = jest.spyOn(console, 'info');
    const response = await request(app).get('/api/version').set('X-Forwarded-For', '203.0.113.9').expect(200);
    expect(Object.keys(response.body).sort()).toEqual(['downloadUrl', 'latest', 'minimum', 'sha256']);
    expect(response.body.latest.versionCode).toBe(release.latest.versionCode);
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    expect(log).not.toHaveBeenCalled(); expect(info).not.toHaveBeenCalled();
  });

  it('refuses inconsistent release info rather than sending it', () => {
    const good = { latest: { versionCode: 37, versionName: 'x' }, minimum: { versionCode: 37 }, downloadUrl: 'https://github.com/SHOnnay/k3ncrypt/releases/tag/v1', sha256: 'a'.repeat(64) };
    expect(androidReleaseInfo(good).sha256).toBe('a'.repeat(64));
    expect(() => androidReleaseInfo({ ...good, minimum: { versionCode: 38 } })).toThrow();
    expect(() => androidReleaseInfo({ ...good, downloadUrl: 'https://evil.example/apk' })).toThrow();
    expect(() => androidReleaseInfo({ ...good, sha256: 'xyz' })).toThrow();
  });

  // K3-109: the web build id is added after the Android fields, which stay the same bytes in the same order.
  it('adds the build id last and leaves every old byte alone; without an id the answer is the old one', async () => {
    const old = `{"latest":{"versionCode":${release.latest.versionCode},"versionName":"${release.latest.versionName}"},"minimum":{"versionCode":${release.minimum.versionCode}},"downloadUrl":"${release.downloadUrl}","sha256":"${release.sha256}"}`;
    const body = async (id?: string) => {
      const app = express(); app.use('/api/version', createVersionRouter(id));
      const response = await request(app).get('/api/version').expect(200);
      expect(response.headers['cache-control']).toBe('public, max-age=300');
      expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
      return response.text as string;
    };
    expect(await body()).toBe(old);
    expect(await body('a1b2c3d4e5f6')).toBe(`${old.slice(0, -1)},"buildId":"a1b2c3d4e5f6"}`);
    // Android reads at most 4,096 characters of the answer.
    expect((await body('a1b2c3d4e5f6')).length).toBeLessThan(4_096);
  });
});
