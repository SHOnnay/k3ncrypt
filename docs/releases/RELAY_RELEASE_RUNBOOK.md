# Relay release runbook (B-releases)

Owner-operated: the owner pushes and deploys. Commands are PowerShell; `<helpers>` below is the private helpers folder on the owner's PC (see the private docs repo).

## Which kind of release is this?

| Release | Maintenance mode | Backup |
|---|---|---|
| **No database migration** (code only; may write new documents the old code already understands) | **Off.** Zero-downtime deploy: Render starts the new instance, health-checks it, then switches traffic. Clients reconnect silently. | Yes, read-only, right before the deploy. |
| **Database migration** (schema/validator/index change, data rewrite) | On, from backup to verified migration (see `RELEASE_CANDIDATE_1.md`). | Yes, with maintenance on, so nothing is written between backup and migration. |

A change to the push route validator (`device_push_routes_v1`) counts as a migration: `wakeSchemaReady` compares it exactly, and `applyWakeSchema` requires FCM off.

## Steps for a release without a migration

1. Word check and tests: `scripts/test-mongo.ps1` and the unit tests green.
2. Backup (read-only, prints a sha256 and document counts; the URI is never printed):
   `powershell -File <helpers>\backup.ps1`
3. Push `beta-now`, then deploy that commit:
   `powershell -File <helpers>\render.ps1 deploy <commit>` and `... render.ps1 wait`
4. Check `/api/health` and `/api/ready` return 200, and `/api/version` returns the expected Android build.
5. Name the rollback commit in HANDOFF before you start; rolling back is `render.ps1 deploy <rollback>`.

## B11 (2026-12-02)

- Kind: **no migration.** B11 reads existing owner records instead of pre-key publications for wake routes and call wakes; it writes nothing new. Every live publication already has an owner (`ownership-count.ps1`: 6 live, 0 not yet owned).
- Backup taken 2026-12-01T18:10Z: 15 collections, 1,406 documents, sha256 `7d6dd34bfd6a…`.
- Rollback: the commit live before B11 (`198c1e2`).
- After deploy: run the queued ring tests (5 killed + locked, 5 background), then read `call_wake_dropped` / `push_route_capture_rejected` lines with `render-logs.ps1`. Since K3-802 each `call_wake_dropped`, `call_wake_result` and `push_route_capture_skipped` outcome logs only its first 5 lines per relay start; the totals are in `GET /api/metrics` (needs `K3NCRYPT_METRICS_TOKEN`).
