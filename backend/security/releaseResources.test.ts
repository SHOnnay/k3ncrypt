import { readFileSync } from 'fs';

test('canonical Docker aliases match and production starts compiled Node without development dependencies', () => {
  const docker = readFileSync('docker/backend.Dockerfile', 'utf8');
  expect(readFileSync('docker/Dockerfile', 'utf8')).toBe(docker);
  expect(docker).toContain('npm run build:backend'); expect(docker).toContain('CMD ["node", "dist/index.js"]');
  expect(docker).toContain('--omit=dev --ignore-scripts --workspaces=false'); expect(docker).not.toContain('ts-node');
  for (const pattern of ['**/node_modules', '**/.git', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.jks', '**/*.keystore', 'android']) expect(readFileSync('.dockerignore', 'utf8')).toContain(pattern);
});

test('every image build passes the commit in, since its context has no git, and the web build publishes its hash', () => {
  for (const file of ['docker/backend.Dockerfile', 'docker/Dockerfile', 'docker/frontend.Dockerfile']) {
    const docker = readFileSync(file, 'utf8');
    for (const name of ['K3NCRYPT_BUILD_COMMIT', 'RENDER_GIT_COMMIT']) {
      expect(docker).toContain(`ARG ${name}=\n`); expect(docker).toContain(`ENV ${name}=$${name}\n`);
      expect(docker.indexOf(`ENV ${name}=`)).toBeLessThan(docker.indexOf('RUN npm run build:backend'));
      expect(docker.indexOf(`ARG ${name}=`)).toBeGreaterThan(docker.indexOf('COPY . .'));
    }
  }
  expect(JSON.parse(readFileSync('package.json', 'utf8')).scripts['build:backend']).toContain('scripts/build-id.cjs dist/build-id.json');
  expect(JSON.parse(readFileSync('client/package.json', 'utf8')).scripts.build).toMatch(/vite build && node \.\.\/scripts\/bundle-hash\.cjs$/);
});
