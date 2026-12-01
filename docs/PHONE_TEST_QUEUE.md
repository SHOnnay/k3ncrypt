# Phone test queue

Every check that needs the owner's physical phone, run in one session. Order:
1. The agent runs the adb-only steps first: screen kept awake during them, `adb shell svc power stayon false` afterwards.
2. Then the agent gives one numbered checklist of the steps that need the owner's hands.
3. Results go into `docs/BACKLOG.md` with evidence labels, and finished items leave this file.

Never: press "They match", touch real chats, tap Answer by adb, or install, run or remove test code in `com.k3ncrypt.app`.

| # | Story | Check | Steps | Record | Hands? | When | Pass |
|---|---|---|---|---|---|---|---|
| 2 | K3-205 | Chat-open jank on step 2 (`b9b4e41`) | phone idle and plugged; `jank-open.sh "K3 Test Caller" 8` then `jank-over32.sh`; twice (second is warm) | % janky, frames >32 ms, 99th | adb only | after 1 | <5% janky and 0 frames >32 ms (RC3: 10.5%, 36). If not met: Perfetto trace of 3 opens, attach |
| 3 | U2 | Owner look-over, Light and Dark | fonts; bars; chat list; avatars AV2-A (both themes); logo = avatar size; chat header; mute dialog; wallpaper + picker; Contact info; boot; Contacts (+ and ⋯, A–Z, search); Calls tab (All / Missed); Settings (profile card, tiles, switches, each page opens); search (names + messages, highlight, recent, empty) | one line per item | **owner** | after 1 | owner OK per item |
| 4 | Bugged | Owner look-over | Settings › Appearance › Bugged; then boot after unlock (log lines are real: fingerprint, keystore, vault ms, chats, relay); chats; a chat; a call; cursor block/line/underscore; accents Cobalt/Amber/Cyan; boot log and dot matrix switches; back to Light and Dark (must look exactly as before) | one line per item | **owner** | after 3 | owner OK |
| 5 | U2 calls | Call end-to-end | phone calls the web test peer (`call-ui-check.sh`; adb taps our own Call button only, never Answer); Loudspeaker on/off; web side leaves | back in the chat with "Call ended · m:ss"; a Calls-tab row; Missed filter | adb + web peer | phone idle | yes / yes / yes |
| 6 | Restore fix (`b02a6c3`) | Identity restore after resume | normal use over several hours: lock the phone, come back, open the app | any "could not be restored" or welcome screen | **owner, passive** | ongoing | never the welcome screen |
| 7 | K3-204 | Unlock → connected | `connect-timing.sh` ×3 | RELAY_CONNECTION ms | adb only | after 1 | ≤1.5 s (last: 1.52 / 1.48 / 1.42) |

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

**Current size:** 7 items; 2 need the owner (look-overs), 1 passive. Run in the order of the "When" column.
