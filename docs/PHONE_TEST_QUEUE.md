# Phone test queue

Every check that needs the owner's physical phone, run in one session. Order:
1. The agent runs the adb-only steps first: screen kept awake during them, `adb shell svc power stayon false` afterwards.
2. Then the agent gives one numbered checklist of the steps that need the owner's hands.
3. Results go into `docs/BACKLOG.md` with evidence labels, and finished items leave this file.

Never: press "They match", touch real chats, tap Answer by adb, or install, run or remove test code in `com.k3ncrypt.app`.

| # | Story | Check | Steps | Record | Hands? | Pass |
|---|---|---|---|---|---|---|
| 1 | K3-301 | Vault safety copy on a real Keystore | the local test-ID run script (installs only `com.k3ncrypt.app.vaulttest` + its tests, refuses any other package, uninstalls both after) | pass/fail; `com.k3ncrypt.app` still installed | adb only | test passes; zero data loss; real app untouched |
| 2 | K3-302 | Lock-mode switch both ways with writes in flight | same script, `LockSwitchDeviceTest` | pass/fail; written vs refused counts | adb only | every acknowledged write reads back; no unreadable record |
| 3 | A7.8 | Install the release candidate over A7.7 | `adb install -r Desktop\K3NCRYPT-A7.8-rc.apk`; open the app | version 0.1.0-beta.38-a7.8, chats and checks intact | adb only (phone unlocked) | opens with no prompt, chats intact |
| 4 | K3-204 | Unlock → relay connected on A7.8 | `connect-timing.sh` ×3 | ms per run | adb only | ≤1.5 s each |
| 5 | K3-201, K3-207 | Phone → web, tap to Delivered | `msg-exact.sh` (5 messages, phone clock) | ms tap→stored, tap→Delivered | adb only | Delivered median ≤1 s |
| 6 | K3-104 | Web → phone, until Delivered | the web test client's sendmany 5 | ms per message | adb only | median ≤2 s |
| 7 | K3-202 | Send while the room is still joining | Owner: kill the app, open it, open the test chat and type and Send at once (within about 1 s) | message shows "Sending…" then Sent/Delivered; no duplicate | **owner's hands** | goes out once, nothing lost |
| 8 | K3-205 | Jank opening a chat (after the split is built) | `jank-open.sh "K3 Test Caller" 8` + `jank-summary.sh` | % janky frames, frames >32 ms | adb only | below 18.5%, fewer than 9 frames >32 ms |
| 9 | K3-105 | 5 answered calls, same Wi-Fi, A7.8 | web test account calls 5 times | connected, seconds from Answer | **owner taps Answer** | 5/5, ≤3 s each |

Item 8 waits until K3-205 is built. Items 7 and 9 need the owner, about 8 minutes together.

**Current size:** 9 items (8 ready), about 40 minutes; 2 need the owner's hands.
