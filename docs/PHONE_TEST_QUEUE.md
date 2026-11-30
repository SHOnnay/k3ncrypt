# Phone test queue

Every check that needs the owner's physical phone, run in one session. Order:
1. The agent runs the adb-only steps first: screen kept awake during them, `adb shell svc power stayon false` afterwards.
2. Then the agent gives one numbered checklist of the steps that need the owner's hands.
3. Results go into `docs/BACKLOG.md` with evidence labels, and finished items leave this file.

Never: press "They match", touch real chats, tap Answer by adb, or install, run or remove test code in `com.k3ncrypt.app`.

| # | Story | Check | Steps | Record | Hands? | Pass |
|---|---|---|---|---|---|---|
| 1 | K3-205 | Jank opening a chat, next step | Perfetto trace of 3 opens on RC2 (installed), then the step-2 build; `jank-open.sh "K3 Test Caller" 8` + `jank-over32.sh` | % janky, frames >32 ms | adb only | <5% janky, 0 frames >32 ms (RC2: 13.4%, 35) |
| 2 | Restore fix (`b02a6c3`) | Identity restore after resume | over several hours of normal use: lock the phone, come back, open the app | any "could not be restored" or welcome screen | **owner, passive** | never the welcome screen; at worst "Try again" |
| 3 | K3-204 | Unlock → connected again | 3 cold starts | ms per run | adb only | ≤1.5 s (A7.8: 1.66 / 1.61 / 1.42 s) |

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

**Current size:** 3 items; 1 needs the owner passively (normal use).
