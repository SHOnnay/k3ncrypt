# Phone test queue

Every check that needs the owner's physical phone, run in one session. Order:
1. The agent runs the adb-only steps first: screen kept awake during them, `adb shell svc power stayon false` afterwards.
2. Then the agent gives one numbered checklist of the steps that need the owner's hands.
3. Results go into `docs/BACKLOG.md` with evidence labels, and finished items leave this file.

Never: press "They match", touch real chats, tap Answer by adb, or install, run or remove test code in `com.k3ncrypt.app`.

| # | Story | Check | Steps | Record | Hands? | When | Pass |
|---|---|---|---|---|---|---|---|
| 1 | RC8 | Install + measure | local RC8 measure script: installs RC8 over the app (data kept), 2 jank passes of 8 opens, 3 cold starts with every stage | sha; % janky, frames >32 ms; RELAY_CONNECTION and each stage | adb only, phone idle | first | jank <5% and 0 frames >32 ms; connect ≤1.5 s. If missed: new trace of 3 opens |
| 2 | U2 | Owner re-check of the changed items | avatars multicolour (Light and Dark); no check in chat header; Contacts shows only "Not checked" in warning colour; Settings opens on its main page after another tab; search: floating field, back arrow cancels, X clears, swipe-back closes search (app stays), results line up with chat rows | one line each | **owner** | after 1 | owner OK |
| 3 | Bugged | Owner re-check against the reference | avatars (square, two letters, reference colours); chat bubbles and composer prompt; lowercase tabs with accent bar; names in Martian Mono; call screen (ring, step log, 3-column controls, end-call bar) | one line each | **owner** | after 1 | owner OK |
| 4 | U2 calls | Call end-to-end (Light and Bugged) | phone calls the web test peer (adb taps our own Call button only, never Answer); Loudspeaker on/off; web side leaves | back in the chat with "Call ended · m:ss"; Calls-tab row; Bugged call log shows real times | adb + web peer | phone idle | yes |
| 5 | Restore fix (`b02a6c3`) | Identity restore after resume | normal use over hours | any welcome screen | **owner, passive** | ongoing | never |
| 6 | Backup v1 | Device round-trip on the test-ID build | build with `-Pk3ncryptDebugIdSuffix=.vaulttest`; run `BackupRoundTripDeviceTest` with argument `backup_round_trip=true` | pass/fail | adb only | any time the phone is connected | pass: records restored, no sessions, safety copy dropped |
| 7 | Backup v1 | Back up on the real app (no restore) | Settings › Backup › Create recovery key (write the words), confirm 3 words, choose a folder, Back up now | two files in the folder; "Last backup" shows the time | **owner** | after RC9 install | both files present; nothing else changed |
| 8 | K3-304/305 | Lost-phone drill | ONLY on a wiped test phone or the test-ID build, never the real app: install, Restore from backup with the folder and the 24 words | contacts still checked; history present; first message each way works after "Secure session renewed" | **owner** + test phone | after K3-307 sending is on | all yes |
| 9 | K3-106 | 5 calls on mobile data | when a SIM with data is available: phone on mobile data, web on Wi-Fi; 5 calls | connected count, seconds to connect | **owner** | when the SIM is available | ≥3/5 without TURN tells us if TURN is needed |
| 10 | K3-307 | Repair end-to-end (after the send switch is on) | test accounts only: force an undecryptable message (test hook), watch the note | note shown; later messages decrypt; contact still checked | adb + web peer | next release | yes |

## Session 2026-11-30 (evening) results
- **K3-301:** passed 4/4 runs [physical device, test-ID build].
- **K3-302:** found a real bug, now fixed; then 3/3 passes [physical device, test-ID build].
- **A7.8 RC installed over A7.7:** opens with no prompt, chats intact.
- **Unlock → connected:** 1.66 / 1.61 / 1.42 s.
- **Phone → Delivered:** median 0.93 s, worst 1.08 s. **Web → phone:** median 1.50 s, worst 1.80 s.
- **K3-202:** "Sending…", then sent once.
- **Calls:** 5/5 connected; 3.5 / 4 / 3 / 4 / 4 s by the owner's count; web side 2–4 s.
- **K3-205 step 1 (RC2 installed over A7.8, data kept):** 12.95% / 13.41% janky (was 18.5%); frames >32 ms 29 / 35 (was 9). Not met.
- **Found and fixed:** after a resume, the identity restore failed once and the welcome screen appeared; nothing was lost, and a restart restored. Now retried, and "Create account" is never offered after a restore failure.

## Session 2026-11-30 (late) results
- **RC3 boot after unlock:** icon, then Mark in motion, then the chat list; no list frame before the Mark (14 frames) [physical device].
- **Insets:** chat, Contact info, Contacts, Calls and Settings headers all sit below the status bar; Contact info is fixed [physical device].
- **Jank on RC3:** 10.53% janky (was 18.5% at baseline, 13.4% on RC2); 36 frames >32 ms; still not met [physical device].
- **K3-204 unlock → connected:** 1.52 / 1.48 / 1.42 s, so 2 of 3 runs meet ≤1.5 s [physical device] [production].
- **RC4 call:** connected; Mute, Loudspeaker and End shown; no route picker without a headset (correct) [physical device] [production]. The return to the chat was not seen, because the owner was using the phone.

## Session 2026-12-01 results
- **RC7 installed** over the app, data kept (sha `832ef978…b22ac`) [physical device].
- **K3-205 jank on RC7:** 14.06% / 13.84% janky, 56 / 47 frames over 32 ms, 99th 85 / 77 ms. Missed, and worse than RC3 (10.5%, 36) [physical device]. A Perfetto trace of 3 opens was taken (15.6 MB, kept locally, not in the repo) and is not yet analysed.
- **K3-204 unlock → connected:** 1.77 / 1.79 / 1.90 s; chat list 0.85–0.99 s. Over 1.5 s, slower than RC3 [physical device] [production].
- **Restore fix:** the log shows one successful restore (57 ms) and no failures; it stays passive.

## Session 2026-12-01 (trace) findings
- **Trace of 3 opens on RC7:** analysed with Perfetto trace_processor v59.1 (official, sha256 checked). There were 5 long frames, one per open or back, up to 65 ms each. Each had ~30 ms of recomposition and ~30 ms of draw recording on the main thread.
- **Cause of the draw time:** every icon (delivery ticks, avatar Marks, row icons) had its own vector painter, which rasterises on the CPU at its first draw, on every chat open.
- **Fixed in `7f332f4`:**
  - icons are rasterised once per process and size;
  - the avatar Mark is drawn directly;
  - the shadow paint is cached.
- **Connect regression (1.8 s):** the new call-history load read the vault at unlock, alongside the connect path. It is moved to after the relay connects (or after 3 s). This is a hypothesis: it was not measured, because the phone disconnected before the stage comparison.

## Session 2026-12-01 (unattended, owner away)
- **RC8** (installed over the app, data kept): jank 18.34% / 21.06%, frames >32 ms 43 / 47; unlock → connected 1.68 / 1.39 / 1.91 s [physical device] [production].
- **RC9 first build crashed on start** (a K3-307 listener list declared below `init`; every build since `d71cf1b`). Found by adb, fixed (`3610814`, regression test that fails without the fix), reinstalled within minutes; nothing released [physical device].
- **RC9 jank** 20.51% / 21.46% (55 / 49 frames >32 ms). Root cause: `IdentityAndConversationScreen` exceeds the ART compiler limit and runs interpreted → K3-205 split [physical device].
- **Call end-to-end (RC10/RC11)**: connected (web: Incoming → Connecting → Connected); Bugged call log showed real steps (reached 0.1 s, secured 2.1 s, audio 4.0 s); Loudspeaker on/off tapped; phone End → back in the chat, no Dismiss; "Call ended · 0:27 · 4:20 PM" visible after the scroll fix; Calls › All "Today · Voice · 0:27" with call back; Missed: "No missed calls" [physical device] [production]. Two bugs found and fixed on the way: calls ending after the Activity was gone were not recorded (`90d4349`); a note after the last message was below the fold (`7a5c26d`).
- **Backup round-trip (test-ID build only)**: OK (1 test); real app lastUpdateTime identical before/after; test packages removed [physical device, test-ID build].
- **Restore-after-resume log**: no data. The timing script clears the log buffer (`logcat -c`), so the owner's normal-use history was lost; from now on the log is copied before any timing run. Stays passive.
- **Unlock → connected on RC11**: 2.14 s, then two misses within 12 s when the app was force-stopped every ~14 s (likely the relay's per-device socket limit while old sockets time out; unconfirmed); a run 45 s later: 1.83 s [physical device] [production].
- RC11 left installed (sha `db1dc4d7…3876`), app on the chat list, stay-awake reset.

## Session 2026-12-01 (evening)
- Phone log copied before every timing run (`logs/phone-*.log`).
- **K3-205 split (A8-rc1)**: compiler-limit warning gone; jank 12.7% / 13.7% / 13.2%, frames >32 ms 37 / 40 / 41 [physical device].
- **Quick restarts**: 4 restarts ~14 s apart with `am start -W`: all connected (1.94 / 2.18 / 1.89 s, 4th connecting). Earlier misses were the script's `monkey` launch not starting the app. Beta builds now log connection stages to catch the one unexplained 20.5 s failure [physical device] [production].

## Session 2026-12-01 (BIG RUN) — owner checks on A8.1 (installed, `40e9193`)
- [ ] Dark: soft blue glow at the top of an open chat; chat list and other screens unchanged.
- [ ] Back from Contacts / Calls / Settings → Chats; back from a Settings page → Settings; back on Chats home leaves the app.
- [ ] Back with search open closes search first (chat list and inside a chat); back with the mute dialog or long-press sheet open closes it first.
- [ ] Add someone (+): three choices; Invite someone → three steps → Create invitation → QR/link shown as before; Scan opens the camera; Paste shows the field. Back from a step → the choices.
- [ ] Same screens in Light, Dark and Bugged look right.
- [ ] Lost-phone drill: queued for after K3-308 (not started).

## Session 2026-12-01 (night) — call/message wake regression
- Reproduced [physical device] [production]: web → phone call, app in background and killed+locked: no ring, no notification; message to killed app: no wake.
- Cause 1 (fixed in A8.2, `android/n1`): background chats never renewed their pre-key publication (7-day relay TTL); the relay records a chat's wake route only while that publication is live. After the fix every saved chat renews daily [physical device]: one more room got a live publication and a route at once.
- Cause 2 (fixed in A8.2): 4 of 6 background rooms never joined (peer bundle 404/403 aborted the join).
- Cause 3 (NOT fixed, needs a decision): those same 4 rooms are older rooms without durable routing ownership whose publication already expired; the relay rejects their join ("Rejected unauthorized routing identity") and cannot be renewed. These chats are cut off until re-invited or a repair path exists.
- [ ] After B11 + A8.2: 5 calls app killed + screen locked, 5 with app in background (target 10/10 ring) — only in rooms that still have a route.
- [ ] Read relay `call_wake_dropped` / `push_route_capture_rejected` counts after the run. (Since K3-802 `call_wake_dropped` logs only the first 5 lines per outcome and relay start; totals are in `GET /api/metrics`.)

## Session 2026-12-02 (after B11 + wake-schema cutover)
- Root cause of "no ring": the DB move to Singapore dropped the push indexes/validators, so `wakeSchemaReady` was false and the relay dropped every call and message wake. Fixed by `cutover-wake-schema.ps1` (recreate, 1024 idle slots, route restored) [production].
- Ring tests, new checked test chat, A8.3: killed + locked 5/5 rang (8–9 s); background 2/2 rang (9–11 s) [physical device] [production]. Rings 8–10 not run (phone unplugged).
- Jank, 8 opens ×2: 9.4% / 15.9% [physical device].
- [ ] Rings 8–10 (background), message timing 5+5, unlock → connected ×3 (owner unlocks).
- [ ] Stay-awake was left ON when the phone was unplugged: run `adb shell svc power stayon false` at next connect.

**Current size:** owner look-overs (U2, Bugged), item 7 (real backup), lost-phone drill and repair e2e after K3-308, mobile-data calls when a SIM is available, restore log (passive).
