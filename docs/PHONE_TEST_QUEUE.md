# Phone test queue

Every check that needs the owner's physical phone. When the owner connects:
1. The agent runs the adb-only steps first: screen kept awake during them, `adb shell svc power stayon false` afterwards.
2. Then the agent gives one numbered checklist of the steps that need the owner's hands.
3. Results go into `docs/BACKLOG.md` with evidence labels, and finished items leave this file.

Never: press "They match", touch real chats, or tap Answer by adb.

| # | Story | Check | Steps | Record | Hands? |
|---|---|---|---|---|---|
| 1 | K3-207, K3-104 | Delivered receipt and message timing on A7.7, phone→web | Web test account held open; adb types and sends 5 messages in the test chat | ms from Send until Delivered, median and worst | adb only (phone unlocked) |
| 2 | K3-204 | Unlock→connected on A7.7 | Force-stop, launch, read `RELAY_CONNECTION`; 3 runs | ms per run | adb only (phone unlocked) |
| 3 | K3-105 | 5 answered calls, same Wi-Fi, app open | Web test account calls 5 times | connected yes/no, seconds Answer→Connected (owner count + phone log) | **owner taps Answer** |
| 4 | K3-104 | Message timing web→phone | web `sendmany 5` (K3-206 fixed, needs its release) | ms per message | adb only |
| 5 | K3-301 | Vault safety copy on a real Keystore | Build and install the debug test-ID build (`-Pk3ncryptDebugIdSuffix=.vaulttest`), run `VaultSnapshotDeviceTest` with `-e vault_snapshot true`, uninstall the test build afterwards. Never against `com.k3ncrypt.app`. | pass/fail | adb only |

**Current size:** 5 items, about 25 minutes; 1 needs the owner's hands (about 5 minutes).
