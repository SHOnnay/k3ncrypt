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

**Current size:** 10 items. Order: 1 (RC8 measure), 6, then the look-overs (2, 3, 7), 4, 5 passive, 8–10 later.
