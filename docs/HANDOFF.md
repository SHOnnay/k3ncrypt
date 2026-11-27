# K3NCRYPT handoff — 2026-11-27

**TL;DR (10 lines):**
Secure 1:1 messages and calls via E2EE relay for two people. Android primary, web second. App lock is off by default; phone-lock mode uses Keystore keys with `setUnlockedDeviceRequired`. Chat list draws in 0.72–0.91 s after launch (A7.3). Call wake rings 10/10 on locked phones and app-killed. **Broken: answer-and-connect unreliable (4/10 connected on 2026-11-27, calls 1–6 never rang, 7–10 took 17–28 s).** The only push blocker is an urgent fix: when a call wake arrives, the app must accept the Answer tap with the user's fingerprint before connecting—no second Accept. **Next: diagnose and fix call reliability; then vault safety net; then lock-mode switch test; then UI polish (U2).**

---

A fresh session should be able to resume from this file alone. Update PROGRESS at the end of every milestone.

Evidence labels: [read code] [unit test] [integration test] [two-browser E2E] [physical device] [production].
Nothing is "working" without the right label. Call-wake, remove-contact, Android hardening and backup need [physical device].

## 1. Target

**Now:** a private family beta on Android that is good enough for everyday use: messages, calls, notifications, and a friendly UI. Then a WhatsApp-level feel without breaking the trust model.
- **Family-ready means:** calls connect 10 out of 10 times, backup and restore work, the UI is friendly (U2), and family members get the signed APK and have their "They match" check done in person.
- **Not doing:** MLS, sealed sender, group calls in v1.0, a LAN/home node before v1.0, a public APK before an update check exists, or ever promising anonymity.
- **Later:** groups using pairwise fan-out (at most 12 members), cross-signed multi-device after v1.0, and the web client served from its own origin with a published build hash. Domain choice comes first.

## 2. Invariants (never weaken)

- Transport never establishes trust. Pinned is not checked. A check is always an explicit user act.
- An identity change invalidates the check and pauses files and calls. Files and calls need a checked, unchanged contact.
- No public directory. Contacts come only from invitations. Names are local and never sent to the server.
- No trackers, CDNs or third-party fonts. Fail closed. Minimal metadata.
- Push wake-ups are content-free: type, a random id and timestamps only.
- **User rules:** only Onnay presses "They match" on his phone. Never touch his real contacts or chats; use the two test accounts. No money changes, no public APK and no domain change without his OK. Never print secrets.

## 3. Environment and operations

| What | Where / How |
|---|---|
| **Web + relay (public)** | `github.com/SHOnnay/k3ncrypt`, branch `main` (live) and `beta-now` (release line) |
| **Android (private)** | `github.com/SHOnnay/k3ncrypt-android-private`, branch `android/n1` (A7.3, versionCode 33) |
| **Web app** | `https://k3ncrypt.onrender.com/` (Render Free, manual deploys, maintenance-mode cutover) |
| **Landing page** | `https://shonnay.github.io/k3ncrypt/` (GitHub Pages from `main`, out of date on purpose, no APK link) |
| **Database** | MongoDB Atlas Free (512 MB). Local dev: native MongoDB on `127.0.0.1:27117` (rs0) |
| **Push (FCM)** | Project k3ncrypt-66c3d, service account = Render Secret File, three `K3NCRYPT_FCM_*` env vars |
| **Signing** | Release key `65:E1:74:59…D2:CF` with rotation lineage, files in `C:\Users\onnoy\k3ncrypt-signing` |
| **Build** | `powershell -File android\scripts\build-release-apk.ps1 -Out Desktop\K3NCRYPT-<version>.apk` → `adb install -r` |
| **Secrets** | Windows Credential Manager, Render Secret File, `C:\Users\onnoy\k3ncrypt-signing`, `C:\Users\onnoy\k3ncrypt-secrets` — never in repos, never printed |
| **Local Mongo** | Native MongoDB on `127.0.0.1:27117` (rs0). Docker/WSL and Android emulator do not work on this PC. Test device: owner's phone over USB |
| **PC environment** | Windows 10 Pro, PowerShell, Git Bash for `.sh` scripts. `.env` leaks into Jest; move it aside for clean unit runs |
| **Production state** | Multiplexed relay ON; call wake ON (from B4, 2026-11-16); all other flags match this file; no migration pending |
| **Git push** | Local hook blocks the agent; Onnay runs `git -C <repo> push origin <branch>` after the secrets check (no review/architecture/signing/google-services/webpeer/secrets in outgoing commits) |

## 4. Plan and decisions

- **Architecture:** pairwise E2EE, two verbs (Archive + Remove, Remove silently drops messages), content-free FCM push, no sealed sender or groups in v1.0.
- **Decisions made:** App lock off by default, fingerprint lock opt-in with relock options. Phone-lock mode: app opens only on unlocked phone (Keystore key with `setUnlockedDeviceRequired`). Call wake content-free with explicit Answer tap. Loader uses Mark in motion (never spinner). Brand intro on cold start (1.5–2.5 s, tap to skip). TURN: Cloudflare free tier as opt-in connection helper (not yet built).
- **Decisions pending (Onnay):** Domain (Student Pack, buy one, or free subdomain — must be decided before family uses web app). Render: stay Free or go Starter ($7/mo for no cold starts). When to delete the two test accounts.

## 5. Completed (with evidence)

| Area | State | Evidence |
|---|---|---|
| E2EE 1:1 messages (web + Android) | Works | [production] daily use |
| Content-free push + app-closed notification | Works | [physical device] [production] |
| Remove contact (online + offline, silent discard) | Works | [physical device] [production] |
| Unread counts persisted | Works (lost once in A7.3 incident) | [physical device] |
| Screenshot block + app lock + relock | Works | [physical device] |
| **A7.3 unlock model:** phone-lock mode, chat list 0.72–0.91 s | Built | [physical device], user check pending |
| Cold-start intro (Mark + motion, tap to skip), 300 ms loader | Built | [physical device] |
| Call wake: 10/10 rings (app killed, screen locked, all cancel/decline/battery cases pass) | Built | [physical device] [production] |
| Answer = one tap + guard tests | Built | [unit test] |
| U1a: mute moved, long-press sheet, chat menu, contact info, Settings regrouped | Built | [physical device] |
| Truth pass: APK link removed, workflows deleted, npm audit 0 high | Done | [production] |
| Relay hardening, crash/exit logging, reconnect resilience | Done | [integration test] [two-browser E2E] |
| Release gate (two-browser E2E, mux on and off) | Green | [two-browser E2E] |

## 6. Broken or open (priority order)

1. **Calls don't connect reliably.** On 2026-11-27 (A7.3, app locked phone): web saw "Ringing…" at 4 s and "Connecting…" at 45 s, never "Connected" by 70 s [physical device] [production]. Earlier (2026-11-16/17): 4/10 connected; calls 1–6 never rang (no relay receipts); calls 7–10 took 17–28 s. No fix applied yet. Diagnosis required (Opus).
2. **No backup.** The A7.3 incident lost 3 local records when the lock-mode switch ran after writers started. A pre-migration encrypted snapshot (safety net) is needed now; backup v1 (24-word key) soon.
3. **The lock-mode switch is untested on a real phone toggle.** Don't toggle app lock until tested on a separate test-ID build.
4. Opening a chat has ~5 janky frames per open (one ~50 ms frame). Fix: split the 2,500-line main screen. Needs restructuring, not built yet.
5. The UI is too plain. U2 design pass (WhatsApp-level friendliness in Slate Trust style), plus U1b call history and U1c web.
6. Android limit: 8 rooms at once (no multiplexed client on Android yet).
7. Web: after a reload the open chat sometimes lands under "Needs attention". Not investigated.
8. Metadata check: confirm no IP logs, add retention/TTLs, padding, and "Always relay calls" option (Cloudflare TURN free tier).

## 7. Known limits and evidence

- Remove contact works end to end, including offline [physical device] [production].
- Call wake rings 10/10 with app killed and screen locked. Caller cancels → Missed. Unanswered → Missed. Decline and battery saver all passed [physical device] [production].
- **Answer-and-connect is not reliable:** 2026-11-27 attempt: never connected. 2026-11-16/17: 4/10 connected. Cause not yet diagnosed. Answer requires the owner's fingerprint by design, so this is an owner action, never adb taps.
- Relock with grace off passed [physical device]. Screenshot block passed [physical device]. App lock toggle works [physical device].
- The relay restarts without warning on Render Free (20 unplanned restarts in 7 days; 2026-11-16 at 04:56 Z during an active call). It logs its exit (B4+) but the restart loss was fixed for peer rejoin, not for waiting calls (see broken #1).
- Full-screen ringing works on this phone (Android 16, OPPO CPH2719) [physical device].
- No TURN. No call history yet (U1b coming). No backup. No multi-device or groups in v1.0. No web vault cross-domain yet (domain must be chosen first).
- 200+ phase reports in `docs/` are out of date; trust this file and the code.

## 8. Next in order

1. **Call reliability:** Opus, diagnose first (why 4/10 connected, calls don't ring), then fix, then verify 10/10 under 5 s on Wi-Fi with Onnay on the phone.
2. Vault safety net: encrypted snapshot before migrations.
3. Test the lock-mode switch on a separate test-ID build on the phone (both directions, no concurrent writes).
4. Chat-screen split (target under 5% janky frames, no 50 ms frame).
5. Backup v1 + lost-phone drill.
6. U2 design proposal (Onnay picks) → build U2 + U1b call history + U1c web.
7. Metadata check (bounded) → landing page refresh.
8. Domain decision → signed APK for family → in-person installs.

## 9. How to work with Onnay

- One bounded milestone at a time. Stop and report in 5 lines or fewer, with evidence labels.
- Give options with a recommendation. Don't rebuild a design concept he likes.
- **For phone tests,** write "PHONE NEEDED" with a numbered checklist. He reports actions with times.
- **Model choice:** Opus for crypto, trust, auth, calls, wire format; Sonnet for UI, docs, tests, infra; Haiku for routine work.
- Never claim "working" before the right evidence label exists. Never press "They match" yourself or toggle app lock on his phone.

---

## Session records (2026-11-14 to 2026-11-27)

### Release B1 (2026-11-14) [production]
Live on `fe4e062` (web N1 + content-free FCM wake). Multiplexed relay detected ON (not in runbook). Call wake flag OFF. Backup verified, old GitHub Release assets archived, Packages not deleted (need GitHub token for `delete:packages`).

### Phone session A7 upgrade (2026-11-14/15)
A6 → A7 upgrade kept chats and checks. Screenshot block passed. Unread survives restart. Remove contact works. Phone calls closed web: Calling → invite delivered → web accepts → Connected [physical device]. Call wake: web call to killed app showed only generic notification (flag was off; fixed in later commits).

### Release B2 (2026-11-15) [production]
Live on `d207153` (web: lost invite re-sent on join, wake answer 4 s). Multiplexed call wake now in relay.

### Ring session B2 (2026-11-15/16)
Step 6 (unlock to answer): **fail.** Rang ~22 s, owner unlocked, app opened over lock screen, no invite reached phone, web stayed "Calling…". Root cause: relay instance replaced mid-call (free plan restart), caller waited, relay lost room state; no peer join notice sent. Wake answer timeout 1.5 s → 4 s. Caller now re-sends invite on peer join (web + Android).

### Release B3 (2026-11-16) [production]
Live on `1d9c488` (web: lost invite resend; relay: exit logging added). Backup verified.

### Ring session B3, step 6 retry (2026-11-16/17)
Phone rang ~22 s, owner unlocked, app opened, full-screen intent worked, owner tapped Answer, app unlock, "Connecting to your caller…", then Missed. Web caller never got invite. Relay instance replaced again mid-call. The reconnect fix covered peer rejoin but not waiting calls.

### Unattended ring session B3 (2026-11-16 afternoon) [production]
10/10 rings on app-killed, screen-locked phone (steps 8, 7, 9, 13, battery saver all pass). Call wake flag left ON after gate was green.

### Release B4 (2026-11-16/17) [production]
Live on `8ae8ad8` (relay exit logging, receiver-refresh flake fix, relay restart rejoin fix). Backup verified.

### A7.3 phone-lock unlock model (2026-11-27)
App lock off by default. Vault key uses `setUnlockedDeviceRequired` (device-v3 mode). Chat list draws 0.72–0.91 s after launch (ui-chat-list snapshot). No prompt on unlock. Cold intro still ~1.85 s. **Incident at 18:16 Z:** lock-mode switch ran after app had started writers. Three cache records (conversation-active, product-unread, ui-chat-list) sealed with old key, then old key deleted → crash. Fix: switch runs before writers, writes fail closed during re-key, every record verified after commit, old key retired only on later open (commits 2953941, 7655aee). **Hand check pending:** lock, unlock, open, time the list; cold relaunch + intro; locked-phone call test; no app-lock toggle; no "They match".

### Call test 2026-11-27 (phone locked, A7.3)
Web: `SETTLE_MS=3000 node webpeer.cjs call 70000`. Result: Ringing at ~4 s, Connecting at ~45 s, never Connected by 70 s [physical device] [production]. **Never delivered to phone.** The one-tap Answer path appears not to have worked. Cause: **diagnosis needed** — answer-and-connect reliability is broken (see broken #1).

---

## Corrections to earlier statements in this file

**None to list in this merge** — the advisory handoff is in sync with current production and code state. The existing HANDOFF was last updated 2026-11-27 and recorded the incident + fix accurately.

---

## Open decisions for Onnay

1. **Domain:** Student Pack, buy one, or free subdomain. Decide before family uses the web app (web vault is local to the domain).
2. **Render plan:** stay Free (cold starts, unannounced restarts) or go Starter (~$7/mo).
3. **Test accounts:** when to delete "K3 Test Caller" and "K3 Test Remove" (after call reliability is fixed).

---

## Test account credentials

Stored only in `C:\Users\onnoy\k3ncrypt-secrets\webpeer\` and `\webpeer2\` (outside all repos). Profiles and passphrases on production.

---

## Decisions made (architecture review 2026-11-10)

- Two verbs: Archive (keeps history) and Remove (silent discard on removed side). Pairwise groups later (not v1.0). Random 24-word recovery key, never passphrase-derived. Android primary, web second; web vault moves to its own origin with the domain.
- Transport never establishes trust. Pinned ≠ checked. Checking is explicit. Identity change invalidates checks and pauses files/calls. Files/calls need checked, unchanged contact. No public directory. Names local only. No trackers, CDNs, third-party fonts. Fail closed. Minimal metadata. Push wakes content-free.
- Not in scope for v1.0: groups, multi-device, LAN/home node, MLS, sealed sender, design polish beyond touched screens.
