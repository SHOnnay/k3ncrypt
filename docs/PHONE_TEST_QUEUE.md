# Phone test queue

Every check that needs the owner's physical phone. When the owner connects:
1. The agent runs the adb-only steps first: screen kept awake during them, `adb shell svc power stayon false` afterwards.
2. Then the agent gives one numbered checklist of the steps that need the owner's hands.
3. Results go into `docs/BACKLOG.md` with evidence labels, and finished items leave this file.

Never: press "They match", touch real chats, or tap Answer by adb.

| # | Story | Check | Steps | Record | Hands? |
|---|---|---|---|---|---|
| 1 | K3-207, K3-201 | Exact phone→web message timing | Build with a receipt log line; tap Send by coordinates; read send/receipt times from the log | ms tap→web received, web accepted→Delivered | adb only |
| 2 | K3-204 | Unlock→connected after parallel joins | 3 cold starts | ms per run | adb only |
| 3 | K3-301 | Vault safety copy on a real Keystore | Separate test-ID build only, never `com.k3ncrypt.app`. Blocked: the build guard allows device instrumentation only on a disposable emulator (owner decision). | pass/fail | adb only |

## Session 2026-11-30 results
- **5 calls, same Wi-Fi, B9:** 5/5 connected, 3 s each from Answer [physical device] [production].
- **Web→phone messages:** median 1.62 s, worst 1.74 s.
- **Unlock→connected:** 1.85 / 1.99 / 2.97 s.
- **Phone→web:** web received ≤3.0 s after the tap command; Delivered ≤4.4 s after the web accepted. Both include tooling delay.

**Current size:** 3 items, about 10 minutes; none need the owner's hands.
