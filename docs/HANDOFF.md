# K3NCRYPT handoff — 2026-11-30

**Status 2026-12-02 (move to Mac)** — full, current handoff is in the private repo `SHOnnay/k3ncrypt-docs` (`HANDOFF.md`, `MAC_SETUP.md`).
- Live: B11 + safeguards (`f89839d`). Pending relay release **B12** (`beta-now` head): removes a metrics import cycle in the push modules that made the call-wake integration suite fail (production showed no such error, but ship it before relying on calls), jest ignores `.claude/` worktrees, local Mongo scripts run on macOS.
- Android: A8.3 on the phone; A8.4 built (pixel icons, 1b fix) + macOS release script fixed (shared debug key, existing lineage, certificate check).
- Waiting on the owner: re-invite brave inc, chrome, ammu; run `make-credentials-archive.ps1`; phone checklist in the docs repo.
- Not started: message speed, connecting stability, WhatsApp chat list, E12, K3-308, invite polish, web U2 (`web-u2`).

**Status 2026-12-02 (night)** — wakes work again.
- B11 live (`e73b6d4`): health/ready 200, `/api/version` → A8. The DB move had dropped the push wake schema (no indexes/validators), so every call and message wake was dropped; fixed by the owner-run `cutover-wake-schema.ps1` (recreate path; the DB user lacks collMod). Rings after the fix: 7/7 (5 killed+locked, 2 background).
- Safeguards (`beta-now`, not deployed yet): `/api/ready` fails + loud log + `wake_schema_not_ready` counter when push is on and the wake schema is missing; `move-db.ps1` re-applies the wake schema and compares every index/validator before switching.
- Android `android/n1`: Bugged pixel icons (`8ce7d0c`, Light/Dark goldens unchanged), 1b first-touch fingerprint fix (`0798cd1`, A8.4 built, not installed: phone unplugged; stay-awake still ON on the phone).
- Not started: message speed, connecting stability, WhatsApp chat list, E12, K3-308, docs repo, invite polish; web-u2 session stopped at the usage limit.

**Status 2026-12-02** — wake regression root cause and B11 + A8.3.
- Cause: a device's wake route (and, in never-owned rooms, its whole admission) depended on its 7-day pre-key publication; background chats never renewed it. Chats left unopened a week lost call and message wakes; 4 older rooms are cut off for good.
- A8.2/A8.3 (`android/n1` head, installed): every saved chat renews daily, joins even if the peer's publication expired, and a chat the relay refuses for good shows "Needs a new invitation" (brave inc, chrome, ammu; plus the test caller). Per-chat beta logs removed.
- B11 (`beta-now` head): wake routes and call wakes follow durable route ownership. Integration tests: offline 30 days keeps routes (fails on old code), removed contact stays revoked, unproven device cannot claim. No migration; backup taken; runbook `docs/releases/RELAY_RELEASE_RUNBOOK.md`.
- Open: 90-day wake routes need an FCM-off schema migration (routes are 30 days, refreshed every join); `backend/api/prekeys.test.ts` has one failure that predates this work.

**BIG RUN status (2026-12-01, late)** — Android `android/n1` `40e9193`, web `beta-now` `a270a42`, both unpushed.
- Done: Dark glow fix (`92f260d`); theme lock (`e68ee59`): 13 screens × Light/Dark/Bugged Paparazzi goldens, gate = `testDebugUnitTest verifyPaparazziDebug`; all old goldens re-recorded after the Dark fix; A8 built (`0.1.0-beta.39`, sha256 `379943cb…2ca377`), `/api/version` + release notes committed; WhatsApp-style back (`e1d56e8`); Invite someone (`65727d6`); A8.1 phone build installed (sha256 `acfa1c90…08c8c5`, not published).
- Waiting on the owner: push both repos, create GitHub pre-release `v0.1.0-beta.39` with the A8 APK, then run `scripts/update-site-download.sh` on `main`.
- Not started: E12 notifications + call-only key (A9), K3-308 authenticated repair, jank work (<5%).

**Start here (10 lines, updated 2026-12-01)**
1. Product: private 1:1 E2EE messages and calls for family. Android is primary (private repo `android/n1`), web plus relay are second (public repo, release line `beta-now`).
2. Production runs B10 (`198c1e2`, relay self keep-alive every 10 min ±60 s; rollback `02211f4`) on Render Free Singapore, database Atlas Singapore. The GitHub "Uptime check" Action is disabled; logs since B10 show no cold start, only the B10 deploy start at 12:13Z.
3. The owner's phone last ran U2 **RC6** (`958a92e`). Since then (not on the phone): AV2-A avatars, Settings ST-A, K3-205 step 2, the Bugged theme (`2d7b0cf`). Build RC7 with the local RC install script (name U2-rc7). None of this is released; v0.1.0-beta.37 is the public beta.
4. Measured on A7.8 [physical device] [production]: calls 5/5 connected, 3–4 s; phone→Delivered median 0.93 s; web→phone median 1.50 s; unlock→connected 1.42–1.66 s; K3-202 queued send works; K3-301 and K3-302 pass on the test-ID build.
5. K3-205: RC7 measured worse (14% janky, ~50 frames >32 ms). The trace showed per-icon CPU rasterisation in draw; fixed in `7f332f4`. RC8 (Desktop, sha `05e70d54…baa6`) is built, but not installed or measured; the phone disconnected. Connect regression 1.8 s: call-history load deferred (hypothesis, unmeasured).
6. K3-307 done for the reader-first release on relay, web and Android: verified fresh sessions accepted inside a 5-minute window; requests and honouring both off until K3-308 turns them on together. Backup v1 export done on Android (`docs/design/BACKUP_V1.md`); restore hidden until K3-308. An independent check of both diffs was run (12 findings; fixed or moved to K3-308).
7. U2: picks in `docs/design/U2-decisions.md`. Built on Android: type scale, bars, chat list, header, mute dialog, wallpaper, call screen and history, Contacts, Calls tab, search, Settings ST-A, avatars, Bugged. Not built: presence (protocol), web U2 (K3-407), wake-only calls in the history.
8. The call-wake gate flake is fixed (`05d0854`: the unlock is awaited apart from the ring; 3/3 passes).
9. Unpushed: web up to `03ae3b0` (K3-307 web, fixes, TURN hide, docs); Android up to `c6ff97c` (K3-307, backup, TURN, fixes). E12 notifications not started.
10. Never press "They match", never touch real contacts, no money changes, no domain change, no APK publishing. Only the owner pushes, after the pre-push word check.

---

## 1. Target
- **Now:** a private family beta on Android that is good enough for everyday use (messages, calls, notifications, a friendly UI). Then a WhatsApp-level feel without breaking the trust model.
- **Family-ready means:** calls connect 10 out of 10 times, backup and restore work, the UI is friendly (U2), and family members get the signed APK with their "They match" check done in person.
- **Later:** groups by pairwise fan-out (at most 12), cross-signed multi-device after v1.0, and the web client on its own origin with a published build hash (domain first).
- **Not doing:** MLS, sealed sender, group calls in v1.0, a LAN/home node before v1.0, a public APK before an update check exists, or ever promising anonymity.

## 2. Invariants (never weaken; add a guard test whenever one is touched)
- Transport never establishes trust. Pinned is not checked, and a check is always an explicit user act.
- An identity change invalidates the check and pauses files and calls. Files and calls need a checked, unchanged contact.
- There is no public directory: contacts come only from invitations. Names are local and never sent to the server.
- No trackers, CDNs or third-party fonts. Fail closed. Minimal metadata.
- Push wakes are content-free: type, a random id and timestamps only. Never print credentials.
- Owner rules:
  - Only the owner presses "They match" on his phone.
  - Never touch his real contacts or chats; use the two test accounts.
  - No money changes, no APK or GitHub Release publishing, no domain change without his OK.
  - Answer on a call is the owner's tap: never adb.
  - Restore the phone's Wi-Fi and data after offline tests, and run `adb shell svc power stayon false` at the end.

## 3. Repos, environment, operations
| What | Where |
|---|---|
| Web + relay (public) | `C:\Users\onnoy\k3ncrypt`, `github.com/SHOnnay/k3ncrypt`, branches `main` and `beta-now` (release line) |
| Android (private) | `C:\Users\onnoy\k3ncrypt-android`, `SHOnnay/k3ncrypt-android-private`, branch `android/n1` |
| Web app | https://k3ncrypt.onrender.com/ (Render Free, service `srv-dashk1gjo6nc73bqlkt0`, manual deploys through the API, maintenance cutover) |
| Landing page | https://shonnay.github.io/k3ncrypt/ (GitHub Pages from `site/` on `main`). Out of date; no APK link, on purpose. |
| Database | MongoDB Atlas Free (512 MB). Local: native MongoDB on `127.0.0.1:27117` (`rs0`). |
| PC | Windows. Docker/WSL and the Android emulator do not work. The test device is the owner's phone (OPPO CPH2719, Android 16, UTC+6) over USB. |
| Push | FCM project `k3ncrypt-66c3d`. The service account is a Render Secret File; the Firebase Android config file is kept outside every repo. |
| Release key | Key `65:E1:74:59…D2:CF` with a rotation lineage. Build: `powershell -File android\scripts\build-release-apk.ps1 -Out <Desktop>\K3NCRYPT-<version>.apk`, then `adb install -r`. |
| Test accounts | "K3 Test Caller" and "K3 Test Remove" on production. Their profiles are in the owner's local tools folder, outside the repos. Delete both at the very end. |
| Local tools | A folder outside the repos: the web test client (logs ICE states and candidate types), Render scripts, backup, the pre-push word check, phone scripts. |
- The agent cannot `git push` (a hook blocks it). The owner pushes after the pre-push word check (a fixed word list must not appear in outgoing commits). On the Android repo one word inside an ordinary UI term gives a known false positive.
- Production env (read 2026-11-29): call wake true, durable routing true, maintenance false, all four multiplexing variables true. The metrics token is not set.
- Release rules: one change type per release, backup before migrations, maintenance cutover, check `/api/health` and `/api/ready`, name the rollback. Wire changes ship reader-first. Runbook: `docs/releases/RELEASE_CANDIDATE_1.md`.

## 4. Completed (with evidence)
| Area | State | Evidence |
|---|---|---|
| E2EE 1:1 messages, web and Android | Works | [production] |
| Content-free push, app-closed message notification | Works | [physical device] [production] |
| Remove contact, online and offline, silent for the removed side | Works | [physical device] [production] |
| Unread counts persisted | Works (lost once in the A7.3 incident) | [physical device] |
| Screenshot block, app lock (now opt-in), relock | Works | [physical device] |
| A7.3 phone-lock unlock model; chat list 0.72–1.03 s after launch | Built; owner hand check pending | [physical device] |
| Cold-start intro (Mark in motion, tap to skip), 300 ms loader rule | Built | [physical device] |
| Call wake: rings with the app killed and the screen locked; missed, cancel, decline, battery saver | Works, 10/10 rang | [physical device] [production] |
| Answer = one tap, no second Accept; guard tests | Built | [unit test] |
| Phone calls web on the same Wi-Fi: connected; ~11 s from accept to connected | Works, slow | [physical device] [production] 2026-11-29 |
| U1a: mute moved, long-press sheet, chat ⋯ menu, contact info, Settings regrouped | Built | [physical device] |
| Truth pass, relay hardening, exit logging, reconnect resilience, release gate | Done | [integration test] [two-browser E2E] |

## 5. Broken or open (priority order)
1. **Calls don't connect reliably.** Diagnosis on 2026-11-29 is in "Call reliability" below. The fix is built but not yet proven on the phone.
2. **No backup.** The A7.3 lock-mode switch lost 3 rebuildable cache records on the only copy of the vault. A pre-migration snapshot (safety net) is needed now, and backup v1 (24-word key) soon.
3. **The fixed lock-mode switch is untested on a real switch.** Don't toggle app lock on the owner's phone until it is tested on a separate test-ID build.
4. Opening a chat has one ~50 ms stutter frame. The fix is to split the 2,500-line main screen function.
5. The UI is too plain: U2 design pass, then U1b call history and U1c web.
6. Android limit: 8 rooms connected at once (no multiplexed client on Android).
7. Web: after a reload the open chat sometimes lands under "Needs attention".
8. Metadata check: no IP logs, retention/TTLs, padding, and an "Always relay calls" option (Cloudflare TURN free tier).
9. Not wired: the Android mid-call mic-loss notice. Inline reply from notifications is deliberately not built.
10. A stored message the phone refuses blocks every later stored message for that room. The relay retries it with backoff, and it was seen on 2026-11-27 at 13:01–13:03Z. A7.4 logs the refusal reason, but the cause is not found yet.

## 6. Decisions made
- Archive and Remove are the only two verbs. Remove silently drops the removed person's messages.
- Call wake is content-free and has a cancel ("Missed call"). Answer is one explicit tap.
- **Second call (2026-11-29): busy.** A different call arriving while one is ringing, connecting or connected is answered with the existing `reject` and never shown or held for later. The same call id is a duplicate and is ignored. Web already did this; Android A7.4 closes the held-invite gap.
- App lock is off by default, and the vault opens only on an unlocked phone. Fingerprint lock is opt-in, with relock options (immediately / 1 min / 5 min / when the phone locks).
- Loader: Mark in motion, never a spinner. A brand intro shows on cold start (1.5–2.5 s, tap to skip).
- TURN: Cloudflare's free tier as an opt-in helper; coturn later if an always-on box exists.
- APK distribution: private draft releases and in-person installs; no public APK until an update check exists.
- Privacy target: "the server can't read anything and keeps almost nothing". Never "anonymous".

## 7. Decisions pending (owner)
- Domain: Student Pack, buy one, or a free subdomain. It must be decided before family uses the web app, because a domain move strands web vaults.
- Render: stay Free (cold starts, unannounced restarts: at least 9 relay starts from 2026-11-27 12:16Z to 2026-11-28 15:10Z) or Starter at about $7/month.
- Connection helper default: calls currently only connect on the same network. Options:
  - turn STUN on by default (Cloudflare sees the IP address);
  - add Cloudflare TURN (free tier, opt-in);
  - keep it off.
- Old GitHub Releases (assets already removed), the ghcr.io package (needs `delete:packages`), 2FA on all accounts, retention for `links`, `device_lifecycle` and `device_identity_registry`.
- When to delete the two test accounts (after the call tests pass).

## 8. Next, in order
1. Call reliability:
   - ship the setup-window fix (web release B5 plus A7.4);
   - the owner runs 10 answered calls, noting same Wi-Fi or a different network;
   - then cut the per-signal cost so connecting takes under 5 s on Wi-Fi.
2. Vault safety net before any key or vault-format migration: an encrypted local snapshot, verified readable, kept until a later launch confirms the migration.
3. Test the lock-mode switch on a separate test build on the phone, with a different applicationId and its own vault.
4. Chat-screen split (under 5% janky frames, no 50 ms frame).
5. Backup v1 plus a lost-phone drill.
6. U2 proposal (HTML on the Desktop), then the owner picks, then the build. Then U1b call history and U1c web.
7. Metadata check, then the landing page refresh after U2.
8. Domain, then a signed family APK, then in-person installs.

## 9. How to work with the owner
- One bounded milestone at a time. Report in 5 lines or fewer, with evidence labels.
- Give options with a recommendation, and don't rebuild a design concept he likes.
- For phone tests, write "PHONE NEEDED" with a numbered checklist of what to do and what to record. He reports his actions with times.
- Start `adb logcat` to a file before any owner phone test: the phone's log buffer only lasts about a day.
- Opus for crypto, trust, authorisation, revocation, wire format and calls. Sonnet for UI, docs, tests and infrastructure.
- Never claim "working" before the right evidence label exists.

## Public beta live and backlog started (2026-11-30, later)
- **B8 live on `660896d`** [production]: `/api/version` and the web resend cap. Rollback `2b3941d`.
- **Public pre-release `v0.1.0-beta.37`** [production]: the APK's SHA-256 matches. The landing page download is live (`d22283b`).
- The backlog lives in `docs/BACKLOG.md` (statuses) and phone checks in `docs/PHONE_TEST_QUEUE.md` (5 items, 1 needs the owner's hands).
- **Built since (not released):**
  - K3-206 web reload after a dead tab (`e0911e5`) [two-browser E2E];
  - K3-203 web caller prepares media while ringing (`f342da6`) [unit test];
  - K3-301 vault safety copy (Android `615e71a`) [unit test];
  - K3-306 analysis.
- **Safety rule:** device tests that touch the vault run only in a separate test-ID build (Keystore keys are per package).

## Speed sprint and public beta prep (2026-11-30)
- **Database moved to Atlas Singapore** (`k3ncrypt-sg`, M0, AWS ap-southeast-1), next to Render Singapore. Copied in a real maintenance window: 1,394 docs, counts matched, indexes migrated.
  - The Mumbai cluster is kept as rollback (`rollback-db.ps1`). Ask the owner before deleting it, on or after 2026-12-07.
  - The first attempt silently failed to redeploy, so it never actually switched. `move-db.ps1` now verifies the deploy commit, that maintenance is really on (`/` answers 503), and that the ready time drops after the switch.
- **B7 live on `2b3941d`**: relay authorization reads run together. A call signal needs 1 database round trip (was about 10); a room join needs about 4–5 (was about 25). No cache; the revocation test covers the batched paths. Rollback `d5ff885`.
- **Measured** [physical device] [production]:

| Measure | Before | After DB move | After B7 / A7.7 |
|---|---|---|---|
| Database round trip from the relay | ~60 ms | ~2 ms | ~2 ms |
| Unlock (cold start) → relay connected | 4.7 s | 2.1 s | not re-measured |
| Message phone → web received | – | – | 3.3 s |
| Message phone → Delivered shown | – | 9 s | 7.7–10.3 s on A7.6 (median 10.1) |
| Call Answer → Connected | 10–21 s | – | not measured (owner away) |

- **Why Delivered took 7–10 s:** after the web accepted, the phone decrypted its whole history twice (2.2 s + 1.3 s) before showing it. A7.7 reads the one message and updates it in place; not yet re-measured (the phone locked).
- **Web endless resend** to a removed contact: a stored message is now resent at most 6 times (5 s to 1 h apart, to recover a lost receipt), then stays sent.
- **Update channel:** `GET /api/version` returns `{latest, minimum, downloadUrl, sha256}` from `backend/config/androidRelease.json` and logs nothing. A7.7 checks it at most once a day, shows an "Update available" banner, and shows a blocking screen below the minimum. The minimum is also enforced from the last saved answer when offline.
- **A7.7** (`0.1.0-beta.37-a7.7`, Android `12847e0`) is installed and on the Desktop. APK sha256 `77afdeecd7cac992715a20558dcf10451d8ffd95ea68d05a0182492de1f37348`.
- **Public beta:** pre-release `v0.1.0-beta.37` on SHOnnay/k3ncrypt and the landing page Download button (`main` `d22283b`), once pushed and released.
- **Open:**
  - 5-call test on the same Wi-Fi (target under 5 s);
  - message timing re-measured on A7.7 (target under 1 s);
  - phone→web 3.3 s before the web receives;
  - the composer before the room is joined;
  - TURN values in Render; mobile data.

## Session 2026-11-29 (B5, B6, A7.4, A7.5, owner call test)
- **B5 live on `3f735bb`** [production]: setup after Answer gets its own 30 s instead of what was left of the 60 s invite. Backup 1,407 docs. Rollback `81b1ca5`.
- **B6 live on `d5ff885`** [production]: undecryptable-message quarantine (web), connection helper on by default, TURN credential minting (off until the two Render values exist), TURN lookup capped at 1.5 s. Gate green on `109690d` and `d5ff885`. Backup 1,472 docs. Rollback `3f735bb`.
- **A7.5** (`0.1.0-beta.35-a7.5`, Android `4c508cf`) is installed on the owner's phone and copied to the Desktop. It contains A7.4 (late-answer setup window, busy rule for a second call, refusal reason logs), plus the quarantine, the helper on by default, TURN fetched while ringing, and per-stage signal timing in the log.
- **Message queue** [physical device] [production]:
  - Two stored messages in the test chat failed to decrypt (`decrypt:IllegalStateException`) on every attempt since 2026-11-27, holding back every later message. Each was quarantined after 3 attempts (20:48:23 and 20:49:25 phone time), and both markers show in the chat.
  - Why the session can't open them is still unknown.
  - The web test account resent its undelivered messages every 5 s meanwhile (39 sends in one 25 s ring).
- **Signal timing** [physical device], A7.5 log, phone to web:
  - Encryption: 0–1 ms.
  - Vault commit: 20–150 ms.
  - Proof: 0 ms (from the reserve).
  - **Relay acknowledgement: 1.13–1.31 s.**
  - Not a small fix (database checks per signal), so it is recorded only.
- **Owner call test, same Wi-Fi, web calls the phone** [physical device] [production]. Owner counts are from the Answer tap; on a locked phone, after unlock.

| # | Phone | Connected | Owner s | Web: accept→Connected |
|---|---|---|---|---|
| 1 | app open | yes | 10 | 11 s |
| 2 | app in background | yes | 15 | 11 s |
| 3 | app killed, locked | yes | 21 | 12 s |
| 4 | app killed, locked | yes | 21 | 11 s |
| 5 | app open | yes | 17 | 15 s |
| 6 | app killed, locked | yes | 19 | 10 s |

  - Mobile-data calls were skipped (the owner has no mobile data).
  - In call 1 the web took 7.4 s from receiving the phone's accept to the offer reaching the phone. That is the largest single gap.
- **Keep-alive:** `.github/workflows/uptime.yml` runs from `main` every 10 min in theory, but ran 4 times in 24 h. UptimeRobot every 5 min (owner) is the real keep-alive.

- **Owner note (locked phone):** after Answer and unlock, the phone always shows "Connecting you to your caller…" first and only then the in-call "Connecting" screen. That is two waiting screens in a row. Fix candidate for U2 or the speed work: one continuous call screen from Answer to Connected.

## Call reliability (diagnosis 2026-11-29)
- **What was lost:** the phone's log from the 2026-11-27 calls is gone; the buffer starts 2026-11-28 15:06. The evidence comes from the relay logs, a new phone→web call and the code.
- **Relay log, 2026-11-27 (UTC+6 on the phone):**
  - 12:57:43Z: one push was sent (18:57 on the phone).
  - 13:01–13:03Z: `offline_mailbox_fifo_head_delayed` on the legacy (Android) transport, attempts 5→9. The phone's first stored message was refused again and again; it was stored about 12:58–12:59Z, the minute the web switched to "Connecting".
- **Cause of "Connecting…" forever** [read code] [unit test] [integration test]:
  - The web invite lives 60 s from the start of the call (`callSecurityPolicy.ts`).
  - That expiry also bounded the call after Answer: `stateMachine.ts` rejects events and `negotiation.ts` rejects offer, answer and candidates once it passes.
  - On Android, `callSetupDeadline` was capped at the invite expiry, and an existing test asserted exactly that.
  - A woken phone answers late (about 45 s on 2026-11-27), and setup takes about 11 s even on a good run, so it ran out.
- **Fix:**
  - On Answer, setup gets its own 30 s window (`CALL_SETUP_AFTER_ACCEPT_MS`) on both sides. The invite still bounds ringing.
  - The web expiry timer is rescheduled on accept. A setup that never finishes still ends as expired.
  - Tests: web `calls.test.ts` and `integration.test.ts` (red without the fix, green with it); Android `AndroidCallControllerLifecycleTest`.
- **Speed** [physical device] [production], phone→web on 2026-11-29:
  - Each phone signal took 1.4–1.5 s from send to sent: a one-time proof plus a relay acknowledgement, one signal at a time, and every ICE candidate is its own signal.
  - The web's answer reached the phone 9 s after the phone's offer. The media path connected 1 ms after the last candidate.
  - So the slowness is signaling, not the network. The next fix is to batch candidates, send without holding the message lock across the acknowledgement, and join the call's room before the background rooms on a wake.
- **No STUN or TURN by default** [read code]: web `iceServers=[]` (observed) and the Android helper is off. Only host candidates are offered, so calls connect only on the same network. The owner decides.
- **Harness note:** the web test client's call command closes the browser at the end of its window without hanging up. Use at least 120 s and hang up explicitly.

## Corrections made while merging the advisor handoff (2026-11-29)
Commit `58041b3` ("merge 2026-11-27 state") had errors. They are corrected here:
- **Production commit.** Production runs `81b1ca5` (B4), not `8ae8ad8`.
- **Call results.** "4/10 connected on 2026-11-27" was the 2026-11-17 result. On 2026-11-27 one answered wake call stuck on "Connecting…".
- **"Never delivered to phone."** This was wrong: the web reached "Connecting…", so the phone's accept arrived.
- **Exit logging.** It shipped in B4 (`a9f018a` in `81b1ca5`), not in B3.
- **Step 6 on 2026-11-15.** It was later corrected to "not run", not "failed".
- **Fingerprint on Answer.** "Answer requires the owner's fingerprint" described the model before A7.3. On A7.3 the phone's own unlock is the only unlock.
- **"Haiku for routine work."** This line was not an owner rule and is removed.
- **Restored content.** The A7 phone checklist, the open decisions (old releases, ghcr, 2FA, retention) and the mic-loss notice were dropped and are restored.
- **The advisor's own text.** Its "relay currently set as recorded" is now explicit (env read 2026-11-29). Its "two calls stuck" could not be confirmed from logs, because only one push was sent at 18:57.

---

# Detailed records (kept from earlier sessions)

A fresh session should be able to resume from this file alone. Update PROGRESS at the end of every milestone.

Evidence labels: [read code] [unit test] [integration test] [two-browser E2E] [physical device] [production].
Nothing is "working" without the right label. Call-wake, remove-contact, Android hardening and backup need [physical device].

### Plan and source of truth
- Plan: the architecture review of 2026-11-10 (owner's `K3NCRYPT_Architecture_Review.docx`): milestones 1–18 and "Do this next".
- Decisions that stand: two verbs, Archive and Remove, with silent discard for the removed person; pairwise groups later (not now); random 24-word recovery key, never passphrase-derived; Android is primary; the web client moves to its own origin together with the domain move.
- Not in scope: groups code, multi-device, LAN/home node, MLS, sealed sender, design polish beyond touched screens. The cold-start loader uses the owner's "Mark in motion" reference unchanged.
- Invariants (add a guard test whenever one is touched): transport never establishes trust; pinned ≠ checked; checking is explicit only; an identity change invalidates checking and pauses files/calls; files/calls need a checked, unchanged contact; no public directory; names are local only; no trackers, CDNs or third-party fonts; fail closed; minimal metadata; push wakes are content-free (type, random id, timestamps). Never print secrets.

### Where things are
| What | Where |
|---|---|
| Web client + relay (public) | `C:\Users\onnoy\k3ncrypt`, `github.com/SHOnnay/k3ncrypt`, release line `main` |
| Android (private) | `C:\Users\onnoy\k3ncrypt-android`, `SHOnnay/k3ncrypt-android-private`, branch `android/n1` (A6, `0.1.0-beta.29-a6`). It is a full copy of the repo plus the current `android/` tree. |
| Android toolchain | `C:\Users\onnoy\android-toolchain` (JDK 17, SDK). Dot-source `android\scripts\windows-env.ps1`. |
| Release build | `powershell -File android\scripts\build-release-apk.ps1 -Out C:\Users\onnoy\OneDrive\Desktop\K3NCRYPT-<version>.apk` (checks the certificate fingerprint `65:E1:74:59…D2:CF`, signs with the rotation lineage). Install with `adb install -r`. |
| Secrets | Windows Credential Manager, the Render Secret File, `C:\Users\onnoy\k3ncrypt-signing`, `C:\Users\onnoy\k3ncrypt-secrets`. Never in a repo, never printed. |
| Local Mongo | native MongoDB on `127.0.0.1:27117` (replica set `rs0`). Docker/WSL and the Android emulator do not work on this PC; the owner's phone over USB is the device. |

Local test notes (Windows):
- Run `.sh` scripts with Git Bash.
- The root `.env` leaks into Jest through dotenv and makes `backend/api/prekeys.test.ts` fail with 500 instead of 503. Move `.env` aside (or run in CI) for a clean unit run.
- `client/.env` points at localhost, so a production client build needs `CHATE2EE_API_URL=https://<origin>` in the environment.

### Production
- Render (free, 1 instance, Auto-Deploy off) serves `main`. Last deployed code: `66b4acc` (web N1 + content-free FCM wake) per the owner on 2026-11-10; confirm with the Render API before any release.
- `K3NCRYPT_DURABLE_ROUTING=true`, `K3NCRYPT_TRUST_PROXY=true`, `K3NCRYPT_MAINTENANCE_MODE=false`; push configured (Secret File + three `K3NCRYPT_FCM_*` variables). Call wake switch is OFF.
- Release rules: one change type per release (relay, web or Android); backup before migrations; maintenance cutover through the Render API; verify `/api/health` and `/api/ready`; name the rollback commit; wire changes go reader-first. Runbook: `docs/releases/RELEASE_CANDIDATE_1.md`.
- No APK or GitHub Release is published without the owner's OK.

### PROGRESS
| # | Milestone | State | Evidence |
|---|---|---|---|
| 1 | Truth pass | **Done 2026-11-12** (branch `chore/truth-pass`) | see below |
| 3 | Remove-contact, relay + web | **Done 2026-11-12** on branch `beta-now` (= `main` + call-wake commits). Not deployed. | [integration test] [two-browser E2E] |
| 4 | Remove-contact, Android | Code done (`195a763`, private repo `android/n1`). **Waits for the relay release and the phone.** | [unit test] only |
| 5 | Call wake, web | **Done 2026-11-13** (`afd5f48`). Found and fixed: the wake was sent to the caller's own address, so it never worked. | [unit test] [two-browser E2E] |
| 6 | Call wake, Android (callee and caller) | Code done (`e5b28ad`). **Waits for the relay release, `K3NCRYPT_CALL_WAKE_ENABLED=true` and the phone.** | [unit test] only |
| 7 | Unread counts in the vault | Web done (`1b6dc07`) [two-browser E2E]; Android code done (`0576fbf`), waits for the phone | web done |
| 10 | Android hardening on by default | Code done (`637405a`): screenshot block and app lock default on, toggles kept; version A7 `0.1.0-beta.30-a7` | [unit test] only |
| 8 | E2E release gate | **Green 3 passes in a row, 2026-11-14**, on `47c3f5e`: `scripts/e2e-gate.sh 3` (14 specs, fresh relay each, durable routing on). Run it from a separate worktree: editing files in the checkout under test restarts its dev servers and makes specs fail (that is what the earlier red pass was). | [two-browser E2E] |
| 9 | Shared fixtures | `call-wake.json` read by Jest and Kotlin; `scripts/check-fixtures.sh` keeps both repos' copies identical (now identical). File-receive gate parity: Android `AndroidFileOpenGateTest` already requires a checked contact. | [unit test] |
| 12 | Monitoring | `GET /api/metrics` (needs `K3NCRYPT_METRICS_TOKEN` on Render, otherwise 404), identifier-free counters; `.github/workflows/uptime.yml` every 10 min. | [unit test] |
| — | A7 APK built | `C:\Users\onnoy\OneDrive\Desktop\K3NCRYPT-A7.apk`, signer `65:E1:74:59…D2:CF`, sha256 `8586d657…a8be`. **Not installed, not published.** | — |
| 2 | Domain + own web origin | Waiting for the owner's domain decision | — |
| 11–13 | Multiplexed relay | Not started. Known gap: `e2e/mux-stage1b.spec.ts` fails at the reload handoff with `Room subscription rejected.` (see `docs/CONVERSATION_PERSISTENCE_REPAIR_ACCEPTANCE.md`). Beta limit stays: at most 8 chats connected at once on Android. | — |
| 14–18 | Schema v2 + padding, replies/reactions, voice notes, TURN, backup v1 | Not started. Next session starts with 14 (design + fixtures only): extend `RoomMessageV1` kinds; today an unknown kind is a hard reject (`modernConversation.ts:1829`, `RoomMessageV1.kt`), so readers must ship first. | — |
| D | Own web origin + build hash | Waiting for the domain decision. | — |

### Release B1 record — live 2026-11-14 [production]
- Production runs **`fe4e062`** (relay + web), deployed by commit id through the Render API. `origin/main` is still `4acd3b4`: the agent cannot push, so the owner must run `git -C C:/Users/onnoy/k3ncrypt push origin main` (local `main` is already at the release). Until then "deploy latest main" on Render would roll production back. Rollback target: `66b4acc`.
- Backup before the release: `C:\Users\onnoy\k3ncrypt-secrets\backups\k3ncrypt-20261114T121614Z.ejsonl.gz` (15 collections, 1,386 documents, read back and counted, sha256 `7aa0f6f454ab…`). Format: gzip of EJSON lines, written by `k3ncrypt-secrets\backup.ps1` (there is no `mongodump` on this PC). The Mongo URI was not in Credential Manager, so the script read it from the Render service environment through the stored Render API key, in memory only.
- Cutover: maintenance on → deploy → health 200, ready 200, every other route 503 → maintenance off → deploy → health 200, ready 200, `/` 200 with HSTS + CSP + COOP, new bundle served (remove-contact and call-wake copy present, no third-party origins), `/api/metrics` 404 without a token. No migration.
- `K3NCRYPT_CALL_WAKE_ENABLED` is still unset (off). It is to be turned on only with A7 on the phone and the checklist running.
- Live site `shonnay.github.io/k3ncrypt`: no APK link, no `.apk` mention.
- Old GitHub Release assets: all three APKs downloaded to `C:\Users\onnoy\k3ncrypt-release-archive\<tag>\` (sizes verified) and deleted from GitHub. Releases and tags remain, with 0 assets.
- ghcr.io `shonnay/k3ncrypt` (public, tags `main`, `nightly`): scanned all 9 layers (14,122 files) and the image config. No `.env`, key, keystore or credentials file; no secret-looking env names or build args; the only match is the system CA bundle. **Not deleted**: the `gh` token lacks `delete:packages`. Owner: GitHub → Packages → k3ncrypt → Package settings → Delete.
- Helper scripts added outside the repos: `k3ncrypt-secrets\render.ps1` (status / env for the two safe flags / deploy / wait), `backup.ps1`, `smoke.ps1`, `archive-release-assets.sh`.
- Phone session **not done**: the phone was plugged in but adb showed `unauthorized` (the "Allow USB debugging?" prompt needs a tap). A7 is not installed.
- Domain: not chosen. Plan with the stop point before DNS: `docs/releases/DOMAIN_CUTOVER_PLAN.md`.

### Phone session record — 2026-11-14/15 (owner away; agent alone with adb and a throwaway web test account)
Setup: phone = OPPO CPH2719, Android 16. "The other side" = a throwaway web account on production driven by Playwright (`k3ncrypt-secrets\webpeer.cjs`); the phone UI is driven through adb (`ui.cjs`, `phone-*.sh`). The pairing was real: the same 30-digit number showed on both sides before "They match" was pressed on each.

**Corrections to earlier statements in this file**
- **The multiplexed relay is ON in production** (`K3NCRYPT_MUX_MESSAGE_DELIVERY=true`, `K3NCRYPT_MUX_PRODUCTION_OPT_IN=true`, and the `VITE_` twins). The web client uses it for every checked contact with a session. Android uses the legacy transport. The default E2E run has mux off, so it did not test what production runs; the gate now runs four specs with mux on as well.

**Proven** [physical device] [production]
| Checklist line | Result |
|---|---|
| 1 Upgrade A6 → A7 | Pass. `adb install -r`, version `0.1.0-beta.30-a7`, chats and checks kept, vault opened (unlock grace is enabled on this phone). |
| 2 Screenshot block | Pass. The window is a secure surface and `screencap` produced no file. App-lock relock after 60 s was not separately observed: with grace enabled the vault reopens without a prompt. |
| 3 Unread survives restart | Pass. Badge 2 for 2 delivered messages, still 2 after the process was killed and relaunched, gone after reading. |
| 4 Remove contact (phone side) | Pass. Contact gone at once, "finishing" line cleared, still gone after kill + relaunch; the phone showed nothing and got no notification afterwards. |
| 4 Remove contact (other side) | **Fail, fixed in `d207153`, not deployed.** Web showed the chat under "Needs attention — Couldn't connect": the multiplexed subscribe refused a room whose other participant was removed. |
| 11 Phone calls a closed web client | Pass after a fix. "Calling… their phone may need to wake" → web opened → invite delivered → web accepted → Connected on both. The first invite send right after the contact joins can fail; Android now retries it (`b8e373e`, in the rebuilt A7 on the Desktop and on the phone). Cancel while waiting: pass, no invite sent. |
| 6–10, 12, 13 Phone rings from a push | **Not proven.** With the flag on, a web call to a killed app produced only a generic "New encrypted activity" notification: the web caller is on the multiplexed relay, where call wake did not exist. Fixed in `7b6c2f6` (relay `mux-call-wake` + web), not deployed. **`K3NCRYPT_CALL_WAKE_ENABLED` was set back to `false`**, as instructed for a failed step. |
| 5 Remove contact offline | Not run yet. |

**Other findings**
- Web: after a reload the open chat sometimes lands under "Needs attention" for that load and opens fine when clicked or on the next load (seen 3 times with the test account, roughly every other load). Not investigated.
- The release on production (`fe4e062`) does not contain the three fixes above. They are local commits on `beta-now` (`7b6c2f6`, `d207153`) and in the private repo (`b8e373e`). **Nothing new can be deployed until the owner pushes `beta-now`/`main`.**
- A7 on the Desktop was rebuilt (sha256 `6d5da590a5c6…`) with the invite retry; that build is on the phone.
- Test leftovers: the web test account has one dead room with the phone (removed on the phone side). Its profile and passphrase are in `k3ncrypt-secrets\webpeer\` and can be deleted.

### Release B2 and ring session — 2026-11-15
- **B2 live on `d207153`** [production] (relay + web: multiplexed call wake, removed-contact room fix). Backup `k3ncrypt-20261115T091152Z.ejsonl.gz` (1,391 docs, verified). Rollback `fe4e062`. Gate green 1 pass including the four multiplexed specs.
- **How multiplexing got turned on (inferred, no audit record):** Render's API keeps no env-change history. The likely change is the pair of `service_updated` deploys of `855096ed` on 2026-10-25 06:47 and 06:51 UTC (an env change in the dashboard triggers that kind of deploy), the same day as commit `d20f4e3` "preserve authenticated offline Mux sends". The gates were added 2026-10-09 (`fcf4e38`) with the runbook saying keep them off; the 2026-11-02 hotfix checklist expected them unset. The owner's Render dashboard Events page may show who changed it.
- **Env vs this file:** all four mux vars `true` (this file said off); `K3NCRYPT_CALL_WAKE_ENABLED=false` again; `K3NCRYPT_METRICS_TOKEN` not set (metrics off). Everything else matches.
- **Unlock grace:** not on by default in A7. It is on for anyone upgraded from A6, because A6 enabled grace at every unlock while app lock defaulted off, and the setting survives the upgrade. Consequence: app lock does not prompt until grace expires. Relock-with-grace-off retest still to do ("Lock now" turns grace off; needs the owner's unlock).
- **Ring steps** [physical device] [production], new test contact checked by the owner (number 52485 07293 34055 31434 11159 54090):
  - Step 8 (killed, locked, nobody answers): **pass.** Rang ~4 s after the call started ("Incoming K3NCRYPT call / Unlock to see who is calling"), stopped by itself, "Missed K3NCRYPT call" posted.
  - Step 6 (unlock to answer): **fail.** Phone rang; the owner opened it (the activity started over the lock screen at 20:43:12 from the notification); no invite ever reached the phone (no `K3ncryptCall` lines at all). Web showed "Ringing..." at t=2 s, i.e. it did **not** wait for the phone: the wake request's answer was not "absent" (most likely "unknown" from the 1.5 s ack timeout on the multiplexed path), so the invite was sent at once to a phone whose vault was locked and whose sockets were closed (screen-off disconnects them), and the relay dropped it ("no receiver"). Nothing re-sends it when the phone rejoins.
  - Full-screen ringing is not allowed on this phone: `appops USE_FULL_SCREEN_INTENT: default; rejectTime=…`. The heads-up fallback rang.
  - **Flag set back to `false`.** Steps 7, 9, 10, 12, 13 not run; step 5 not run.
  - Proposed fix (not started): (1) the caller re-sends the invite when the contact joins while the call is still ringing (web and Android); (2) raise the wake ack timeout to ~4 s and treat a timeout during the first seconds as "wait", not "call now"; (3) E2E: caller sees presence unknown, callee joins later, call still connects.
- Test account kept on purpose: the ring steps must be re-run after the fix. Its passphrase and profile are only in `k3ncrypt-secrets\webpeer\`.

### Correction and fix — 2026-11-15 evening
- **Step 6 is "not run", not "failed".** At 20:43:12 the owner only unlocked the phone's lock screen. The log shows the system's full-screen intent woke the phone and started K3NCRYPT over the lock screen (`Waking up from Dozing … details=com.android.systemui:full_screen_intent`, then `START … MainActivity` from System UI pid 3238). Full-screen ringing does work on this phone.
- **Callee defect found and fixed (`75f52f5`, private repo):** with unlock grace on, the app could open its vault through grace and move to "Connecting to your caller…" without an Answer tap. Now only an explicit Answer answers, Answer always uses the app's own device authentication, and grace cannot resume while a wake rings or is being answered (guard test `unlockGraceCannotAnswerOrOpenTheVaultDuringACallWake`). The normal incoming-call screen still needs its own Accept.
- **Root cause of the lost invite, refined:** on the multiplexed relay an invite to an absent contact is refused outright, so the web caller's call failed at once. On the legacy path it was silently dropped. Fixed in `5604f5f` (web/service) and `75f52f5` (Android): the call keeps ringing to its normal expiry, and the invite is (re)sent each time the contact joins while unanswered. A receiver that already has it refuses the duplicate. The wake answer timeout went from 1.5 s to 4 s. E2E `call-wake.spec.ts` now includes a test that withholds the wake answer so the invite is lost; it was red before the fix and is green after, on both transports. Release gate green (1 pass incl. multiplexed specs) on `5604f5f`.
- A7 rebuilt with both Android fixes (sha256 `1a5484e164005da7…`) and installed on the phone.
- **Not deployed:** `5604f5f` is local; Render builds only from GitHub and the agent cannot push. Call wake stays `false` until it is live.

### Session 2026-11-16 (B3, relay restart, step 5, relock)
- **B3 live on `1d9c488`** [production] (web: lost invite re-sent on join; wake answer 4 s). Backup `k3ncrypt-20261116T042530Z` (1,394 docs). Rollback `d207153`.
- **Step 6 retry failed, flag set back to `false`** (deploy `dep-dbt8smrbc2fs73df8utg`, live 05:09 UTC). Phone side worked [physical device]: rang at ~22 s, full-screen intent started the app, owner tapped Answer, app unlock, "Connecting to your caller…", then "Missed". The web caller stayed on "Calling… their phone may need to wake" throughout; no invite reached the phone.
- **Cause: the relay instance was replaced mid-call at 04:56:54Z** [production]. Instance `jhlb4` → `xxbls`; no deploy, no Render event, no stack trace; memory 68 MB of 512 MB, CPU ~0. The service is on Render's **free plan** ("Render might restart a Free web service at any time"). Of 33 relay starts in 7 days, 20 are deploys; the rest are mostly cold starts after idle. Restarts do not follow phone reconnects (yesterday's phone session ran 09:18–14:47Z on one instance, through many reconnects and wakes). Local repro (native Mongo, mux, pending wake, contact reconnecting; 3 runs) showed no relay crash, rejection or memory spike [two-browser E2E].
- **Defect behind it:** relay memory (rooms, subscriptions) is lost on restart. When the contact reaches the new relay first, the caller's resubscription answer says the contact is there, but nothing released the caller's wait, and no peer notice ever comes. Fixed on all three transports: web mux (`multiplexedRelayConnection.ts`), web legacy (`socketIoRelayTransport.ts`), Android (`SocketRelay.kt`, private `9238178`). A join or subscribe answer that newly shows the contact releases the waiters, so a waiting call sends its invite and a ringing call re-sends it.
- **Commits:** web/service `253cf99` (flake fix) and `8ae8ad8` (reconnect fix, E2E `e2e/relay-restart-call.spec.ts` + `playwright.restart.config.ts`, added to `scripts/e2e-gate.sh`); Android `9238178`. The restart E2E kills the relay with SIGKILL while Alice waits for Bob. Alice is held off the new relay until Bob is back, as the phone was. The call must ring within 6 s of Alice's own rejoin. Without the fix: red, 9.7 s (only a later, unrelated resubscription by Bob's web client rescued it; a phone would not). With it: green on mux ×2 and legacy [two-browser E2E]. Android unit test `RelayRestartPeerJoinTest`; `:network` and `:app` unit tests green [unit test].
- **Exit logging** `a9f018a`: the relay logs `uncaught_exception` and `process_exit` (code, uptime, RSS) before dying, so the next unexplained restart shows whether the process exited or was killed from outside.
- **Flaky "Incoming call is unavailable" (1 in 3 mux call-wake E2E runs) explained and fixed.** On the callee, a message-triggered call-receiver refresh finished after the invite had rung. It swapped in a new call composition, and the conversation routes signals to the newest one, so Accept found no call. Now a refresh keeps the composition while it holds a live call (`modernConversation.ts`, `repository.hasLiveCall()`), and the receiver stays the same. Regression test in `modernConversation.test.ts`: red without the fix, green with it [unit test].
- **Relock with grace off: pass** [physical device]. 11:45 local "Lock now and revoke grace", 11:46 app unlock, more than 70 s away, 11:49 reopen asked for the app unlock and no chat showed before the fingerprint. Settings shows "App lock is on". The button is the second one in "App protection" at the top of Settings, always shown.
- **Step 5 (remove contact offline): pass** [physical device] [production], with a second throwaway web account "K3 Test Remove" (kept in a local folder outside the repos). Invitation accepted on the phone (not checked); web message "step5 before removal" Delivered and shown. Wi-Fi and data off, then More → About contact → Remove contact (dialog named "Remove K3 Test Remove?") → Remove. Chat and contact rows gone at once while offline; "Finishing on the server" shown. Network restored and the app relaunched: still gone, finishing line cleared within about 2 minutes (still shown at +40 s). Still gone after force-stop and relaunch. The removed web account's next message stayed "Sent", never "Delivered"; no phone notification and nothing shown. The web side shows no removed or couldn't-connect hint.

### Unattended ring session — 2026-11-16 afternoon (owner away)
- Gate green on `8ae8ad8` (1 pass, incl. multiplexed specs and the new relay-restart spec on both transports) [two-browser E2E]. **Not deployed:** the agent cannot push. Production still runs `1d9c488`.
- A7 rebuilt with `9238178` (sha256 `53d363fd49e6e1d8…`) and installed over the app (data kept). The reinstall ended unlock grace, so the app now needs the owner's device unlock.
- **Call wake ON** via maintenance cutover on `1d9c488` (deploys `dep-dbtfb5brjlhs73f6btu0`, `dep-dbtfbtjm8hqs73ap3kog`; health and ready 200; maintenance off).
- Ring steps [physical device] [production], caller = web account "K3 Test Caller", phone app killed and screen locked:
  - Step 8 (nobody answers): **pass.** Rang ~4 s after the web call began, stopped by itself ~50 s later, "Missed K3NCRYPT call" posted. The full-screen ringing screen came up over the lock screen.
  - Step 7 (caller cancels): **pass.** Ringing stopped after the cancel; missed-call notification posted again during the test.
  - Step 9 (decline): **pass.** The ringing screen shows "Unlock to answer" and "Decline". Decline stopped the ringing at once and left no missed-call notice; the caller rang out ("Calling…", never told of the decline).
  - Step 13 (battery saver on): **pass.** Rang, then missed after cancel. Battery saver set back off.
  - 10-ring count: **10/10 rang**, each ~4–5 s after the web call began (web cancels after 20 s).
  - Call wake **left ON**: no ring step failed.
- **Waiting for the owner** (needs a fingerprint, an Answer tap, or a push):
  1. Push: `git -C C:/Users/onnoy/k3ncrypt push origin beta-now` and `git -C C:/Users/onnoy/k3ncrypt-android push origin android/n1` (pre-push word check clean on both). Then release B4 = `abdb56a` (relay exit logging + call fixes; no migration, no wire change; rollback `1d9c488`).
  2. Unlock K3NCRYPT once with the fingerprint (the reinstall ended grace).
  3. Step 6 ×10 (answer and connect): app killed, screen locked, web calls, Answer → app unlock → incoming-call screen → Accept → two-way audio. Best after B4 is live.
  4. Step 10 (app in the background, phone unlocked): heads-up → tap → incoming-call screen without a new unlock.
  5. Step 12: Settings → Apps → K3NCRYPT → Full screen notifications off, repeat step 8 once, then turn it back on (a system setting the agent did not change).
  6. After the checklist: delete both test accounts on production ("K3 Test Caller", "K3 Test Remove") and their local folders.

### What is blocked on the owner (2026-11-13)
1. **Push.** A local hook blocks `git push` for the agent. Nothing since `66b4acc` is on GitHub, so nothing can be deployed (Render builds from GitHub `main`). Run: `git -C C:/Users/onnoy/k3ncrypt push origin main beta-now` and `git -C C:/Users/onnoy/k3ncrypt-android push origin android/n1`. Then say whether `beta-now` may be fast-forwarded into `main` for the release.
2. **Release B1 (relay + web, one Render deploy; they ship together from this repo).** No migration, no wire change that old clients cannot read (new relay events are additive; call wake stays OFF until step 3). Rollback = `66b4acc`. Runbook: maintenance on → deploy → `/api/health`, `/api/ready` → maintenance off → smoke test.
3. **Call wake switch:** set `K3NCRYPT_CALL_WAKE_ENABLED=true` on Render only after B1 is live and the A7 APK is on the phone.
4. **Phone session** (one USB session): the checklist in "Phone checklist A7" below.

### Phone checklist A7 (after B1 is live)
Build: `powershell -File android\scripts\build-release-apk.ps1 -Out C:\Users\onnoy\OneDrive\Desktop\K3NCRYPT-A7.apk`, then `adb install -r`. A second device or the web client is the other side. Record pass/fail and anything odd for each line.
1. Upgrade install over A6 keeps chats and checks; Settings shows 0.1.0-beta.30-a7.
2. Hardening: a screenshot inside a chat is blocked; after 60 s in the background the app asks for the device unlock; both toggles in Settings work.
3. Unread: receive 3 messages in a chat that is not open, force-stop the app, reopen and unlock → badge still shows 3; open the chat → badge gone; reopen → still gone.
4. Remove contact (from Contacts menu): chat disappears; "Removed. Finishing on the server…" goes away within seconds; force-stop and reopen → still gone. From the other side: send a message → it stays "Sent", never "Delivered"; call → rings out. The phone shows nothing and does not ring.
5. Remove contact in airplane mode: chat disappears at once; turn the network back on, unlock → the "finishing" line clears.
6. Call wake, app killed, screen locked: call from the other side → phone rings with "Incoming K3NCRYPT call / Unlock to see who is calling" (full screen or heads-up). Unlock to answer → "Connecting to your caller…" → normal incoming-call screen with the caller's name → Accept → two-way audio. Repeat 10 times; count successes.
7. Same, but the caller cancels before the phone is unlocked → ringing stops, "Missed K3NCRYPT call" notification.
8. Same, nobody touches the phone → ringing stops by itself after about 45 s, missed-call notification; the caller sees "No answer" after 60 s.
9. Decline from the notification → ringing stops; the caller rings out.
10. App in the background (not killed), phone unlocked: call → heads-up rings → tap → incoming-call screen appears without a new unlock.
11. Phone calls a closed web tab or a second phone that is asleep: "Calling… their phone may need to wake"; cancel works; when the other side opens the app the call rings there.
12. Android 14+: Settings → Apps → K3NCRYPT → "Full screen notifications": test line 6 with it on and with it off.
13. Battery saver on: repeat line 6 once.

### Milestone 3 record (remove contact, relay + web)
Not pushed: `main` is 1 ahead of origin (`4acd3b4`, truth pass); a local hook blocks `git push`, so the owner runs `git push origin main`. Until then the site still shows the APK link. `beta-now` is local only.

- Relay (`bcae705`) [integration test, `backend/security/contactRemoval.mongo.test.ts` 4 passed]: `DELETE /api/chat-link/:channel/routing/:address` is repeatable (200 again, 410 if the room is deleted), then deletes waiting mail for that address, withdraws its wake route and ejects its live socket. Mail sent to a self-revoked address is accepted and dropped with the normal "stored" ack (silent discard). The identity lookup still serves the removed side's pinned identity. Not deployed.
- Service: `readContactRemovalRequest`, `purgeRemovedConversation` (`service/src/crypto/modernConversation.ts`), `revokeContactRoute` (`service/src/crypto/contactRemoval.ts`, works from the vault alone so the outbox can retry after a restart).
- Web: `removeContact(roomId)` in `ChatContext`. One vault transaction writes the tombstone, drops the chat from the list and queues the relay notice (`product-session/removal-outbox`); then the live conversation is closed, the session, keys, pinned identity, saved messages, file details and mute entry are deleted, and the outbox is drained (on unlock, on `online`, every 60 s while pending; abandoned after 30 days). "Removed. Finishing on the server…" shows while a notice is pending. Header "Remove contact", Settings "Remove contact" (was Block) and every Remove button use it.
- Evidence: `client/src/product/contactRemoval.test.ts` 5 passed [unit test]; `e2e/remove-contact.spec.ts` 2 passed [two-browser E2E] (peer's later message stays "Sent", never "Delivered"; removed chat gone after reload; offline removal finishes later); full Jest 1347 passed; tsc, ESLint, production build clean.
- Decisions made here: Remove deletes that chat's history on this device (Archive is the choice that keeps it), because nothing could show orphaned history. Removing your own unaccepted invitation does not delete the room; the invitation simply expires (24 h).
- Finding for milestone 8: the default E2E relay runs with durable routing OFF, unlike production. `PLAYWRIGHT_DURABLE_ROUTING=true` turns it on (golden-path, modern-conversation and file-trust-gate pass with it); `remove-contact.spec.ts` skips without it. Consider making it the default.
- Relay release needed before Android can use it: relay-only change, no migration, rollback = current production commit.

### Milestone 1 record
- Site: the public APK download link, its hash line and install steps are removed from `site/index.html`; the page now says Android is a private beta. Takes effect when `main` is pushed (`pages.yml`).
- `npm audit`: 0 high (was 1: `vite` dev server), 9 moderate, 7 low; production tree (`--omit=dev`) 6 moderate, all through `firebase-admin`. `npm audit --audit-level=high` exits 0.
- `android/` (135 stale files) removed from the public repo. The Android backup-rules guard in `backend/security/releaseResources.test.ts` went with it; the same test stays in the private repo next to the real tree.
- Inherited workflows removed: `npm-publish.yml` (published an SDK to npm on every GitHub Release) and `docker-publish.yml` (**ran daily and pushed a signed image of `main` to `ghcr.io`**, last success 2026-11-11).
- `security-check.yml` pinned to `ubuntu-24.04`: it has been red on `main` since `ubuntu-latest` became 26.04, which Playwright 1.59 cannot install on.
- Verification: Jest 1328 passed, 106 skipped, 0 failed with `.env` moved aside [unit test]; `tsc` and ESLint clean; production client build ok.

### Open decisions for the owner
1. **Old GitHub Releases** `v0.1-beta` and `v0.1.0-beta.2` still carry APK assets that anyone with the URL can download. Options: delete the assets (recommended), delete the releases, or keep them. Irreversible, so it waits for the owner.
2. **Published container images** on `ghcr.io/shonnay/k3ncrypt` from the removed daily workflow. Recommended: delete the package or make it private (GitHub → Packages).
3. **Domain** for the relay and the separate web origin (milestone 2 and part D).
4. Two-factor on GitHub, Render, Atlas, Firebase and DNS (owner action).
5. Retention for `links`, `device_lifecycle`, `device_identity_registry`.

### Session 2026-11-16/17 (B4, step 6, U1 proposal)
- **B4 live on `81b1ca5`** [production]: relay exit logging, the receiver-refresh fix and the restart rejoin fix. Backup `k3ncrypt-20261116T142652Z` (1,409 docs, verified). Maintenance cutover, then health and ready returned 200, and the smoke check passed. Call wake is still ON. Rollback `1d9c488`.
- Step 6: 4 out of 10 connected (see Known limits). It must be re-run by the owner, who answers with a fingerprint.
- U1 (usability UI pass): proposal only, nothing built. The file is on the owner's Desktop as `K3NCRYPT-UI-proposal.html`. It covers loader, chat list, chat, call screen, call history (local, in the vault), contact info and settings, Android first and then web, with A/B options. The owner picks, then the build starts. The loader in A7 is Mark in motion for cold start, unlock and call connecting. Opening a chat, busy states and file transfer still use Material progress bars. Open question: the owner asked for a "spinning" mark, while the reference says "never a spinner" (option L1).

### A7.1–A7.3 and the vault re-key incident (2026-11-17 to 2026-11-27)
- A7.1 (U1a), A7.2 (intro, relock options, one-tap answer, message-list split) and A7.3 are installed on the owner's phone only; there is no GitHub Release.
- **A7.3 unlock model:** app lock is off by default. The vault key is a Keystore key with `setUnlockedDeviceRequired`, so it opens on an unlocked phone and cannot decrypt on a locked one. Fingerprint app lock is opt-in, with relock options.
- **Unlock speed:** the 5 s came from decrypting the full history before the list could draw. The list now draws from an encrypted snapshot (`ui-chat-list`) [physical device]: drawn 0.72–0.79 s after launch, vault open about 20 ms with no prompt. The intro still runs to about 1.85 s.
- **Incident 2026-11-27** [physical device]: the first switch to phone-lock mode ran after writers had started.
  - Three cache records (`conversation-active`, `product-unread`, `ui-chat-list`) were sealed with the old key after the switch, and became unreadable when the old key was deleted.
  - The app crashed at launch (18:16 and 18:18).
  - A read-only tally found every other record readable: messages, conversations, sessions, identity and the outbox.
  - The fix, in Android commit `2953941`:
    - unreadable records in rebuildable cache namespaces are removed and rebuilt; anything else is kept and reported;
    - the switch runs before any writer starts, and writes fail closed while re-keying;
    - every record is verified after the commit;
    - the old key is retired only on a later open, once everything verifies.
  - **Lesson:** a key migration must run before the app starts writers, and must never delete the old key in the same run.
- **Opening a chat:** still about 5 janky frames per open (one ~50 ms frame: ~30 ms recomposing the single screen function, ~22 ms drawing). The janky-frame percentage looks low only because loader frames dilute it. Fixing it needs the whole chat screen split out of the large screen function, which is a larger refactor.

### Known limits and risks
(Updated 2026-11-17 to match the evidence from the 2026-11-16/17 sessions.)
- Remove contact works end to end, including offline removal: the contact disappears at once and stays gone after a force-stop, the removed side's messages stay "Sent" and are dropped in silence, and web shows no hint [physical device] [production].
- Call wake is ON in production. With the app killed and the screen locked, it rang 10 out of 10. Caller cancels → Missed, unanswered → Missed, decline, and battery saver all passed [physical device] [production].
- **Answer-and-connect is not reliable:** step 6 connected 4 out of 10 (2026-11-17). Calls 1–6 never rang, and their call messages got no relay delivery receipts. Calls 7–10 rang at about 4 s but took 17–28 s to reach "Connected". The cause is not investigated. Note that Answer needs the owner's fingerprint by design, so step 6 is an owner step: the adb taps used here are not a valid substitute.
- Steps 10 (app in the background, phone unlocked) and 12 (full-screen notifications off/on) are not yet run.
- App lock and FLAG_SECURE are on in A7. Relock with grace off passed, and the screenshot block passed [physical device]. File-receive gate parity with web still needs to be re-checked on `android/n1`.
- The relay restarts without warning on Render's free plan: 2026-11-16 04:56Z, no deploy, 68 MB of 512 MB, no stack trace. It now logs the process exit (B4). The reconnect fix (B4) covers a peer that rejoins after a restart [two-browser E2E], but not the 2026-11-17 missed rings above.
- Android: one socket per chat, at most 8 (1 foreground + 7 background). Relay caps: 10 sockets per proven device, 64 per IP.
- No TURN. The decision is to use Cloudflare's free tier as the opt-in connection helper (not built). No backup: a lost phone is a lost identity.
- No call history: the Calls tab shows only the current call. That is U1, proposed and waiting for the owner's choices.
- Web: after a reload, a chat sometimes lands under "Needs attention" for that load. Not investigated.
- Web users trust the host that serves the code (disclosed in the app). The web vault lives in the browser under the current address, so moving the domain later strands web users' vaults; decide the domain before family uses the web app.
- Full sequential E2E is not green: three call specs fail only in the long run ("Ringing..."), pass alone; two mux specs are known gaps (mux is off in production).
- Atlas Free 512 MB; rooms and devices are never deleted yet.
- 200+ historical phase reports in `docs/` are not current; trust this file and the code.

### History (short)
- 2026-11-03 RC1 (`m3/hardening`) deployed: fail-closed routing, storage and socket caps, reproducible WASM, HSTS/COOP/CSP.
- 2026-11-04 UX Part A2 deployed; optional connection helper (STUN).
- 2026-11-05/06 Shared identity comparison fixture (Jest + Kotlin); call fixes.
- 2026-11-09 Web N1 (sounds, unread badges, mute, notification offer) and content-free FCM wake on `main`; Windows test runner.
- 2026-11-10 Android A5 on the owner's phone, A6 built (`K3NCRYPT-A6.apk`); call wake relay + web drafted on `feat/call-wake`.
