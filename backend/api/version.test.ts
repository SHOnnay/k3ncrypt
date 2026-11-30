import express from 'express';
import versionRouter, { androidReleaseInfo } from './version';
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
});
