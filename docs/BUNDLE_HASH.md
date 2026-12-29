# Build id and published bundle hash

**Build id.** `scripts/build-id.cjs` makes one id for the relay and the web bundle: the first 12 characters of the
commit. It takes the commit from `RENDER_GIT_COMMIT`, from the image build argument `K3NCRYPT_BUILD_COMMIT`
(`--build-arg K3NCRYPT_BUILD_COMMIT=$(git rev-parse HEAD)`), or from a clean git checkout. Otherwise it is `unknown`, and
the app says nothing about versions. The relay adds it to `GET /api/version` as `buildId`.

**Bundle hash.** `npm run client:build` ends by writing two static files, served with the web app:

- `/bundle-files.sha256`: the SHA-256 of every file of the bundle, sorted by path
- `/bundle-hash.json`: the build id, and the SHA-256 of `bundle-files.sha256` (also shown in Settings > About security)

To compare, check out the same commit, run `npm ci --include=dev && npm run client:build` with the same public build
settings, and compare `client/dist/bundle-files.sha256` with the published file.

**What it is good for.** It can show a mistake: the wrong commit, or a changed or missing file. The server that sends the
page also sends the hash, so it proves nothing against a dishonest server.

**What can differ** for the same commit:

- the public settings that are compiled in: `CHATE2EE_API_URL`, `CHATE2EE_ICE_SERVERS`,
  `CHATE2EE_ICE_TRANSPORT_POLICY`, `K3NCRYPT_FILES_RETENTION_CHOICE`, `CHATE2EE_ENABLE_DEBUG_LOGS`, any `VITE_*`
- whether the build id is known
- untracked files in `client/public`, and packages not installed from the lockfile

The WebAssembly files in `crypto-wasm/pkg` are committed already built. The hash covers them, but does not show that they
come from the Rust source.
