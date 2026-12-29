# K3NCRYPT backlog: epics and stories

Advisor draft of 2026-11-30, checked against the code, HANDOFF and production on 2026-11-30 (changes listed at the end).

- **Estimates:** agent working days (1 day is about one long agent session). Calendar time is longer where a story needs the owner's phone or a decision.
- **Status:** To do · In progress · Built, awaiting phone · Done (with the evidence label named).
- **Phone checks** are collected in `docs/PHONE_TEST_QUEUE.md` and run in one session.
- **Models:** Opus for crypto, trust, authorisation, wire format and calls; Sonnet for UI, docs, tests and infrastructure.

## 2026-12-01 BIG RUN additions

| ID | Story | Status |
|---|---|---|
| U2-D1 | Dark: reference glow behind messages | Built, awaiting phone (`92f260d`) [unit test] |
| T-LOCK | Theme regression lock: 13 screens × Light/Dark/Bugged snapshots | Done (`e68ee59`, `65727d6`) [unit test] |
| A8 | Release 0.1.0-beta.39 | Built and committed; waits for the owner's push and GitHub pre-release |
| NAV-1 | WhatsApp-style back (search → level up → Chats → exit) | Built, awaiting phone (`e1d56e8`) [unit test] |
| INV-1 | Invite someone: chooser + three-step intro, three themes | Built, awaiting phone (`65727d6`) [unit test] |
| E12 | Notifications (names-only/full preview, Reply, call-only key) as A9 | To do |

## Timeline summary

| Phase | Epics | Agent days | Calendar (realistic) |
|---|---|---|---|
| Public beta, solid | E1, E2, E3 | 9–12 | ~2–3 weeks |
| Friendly beta (WhatsApp-like feel) | E4, E7, E8 | 10–13 | +2–3 weeks |
| Production-grade beta | E5, E6, E9 | 11–14 | +2–3 weeks |
| v1.0 | E10, E11 | 8–11 + external assessment | +2–3 weeks |
| **Total** | | **38–50** | **~8–12 weeks** |

**Order:** E1 → E2 → E3 → E4 → E7 → E8 → E5 → E6 → E9 → E10 → E11. Stories that need no phone keep moving while phone checks wait in the queue.

---

## E1: Ship the public beta
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-101 | Release B8 (version endpoint + web resend cap) | gate green, health/ready 200, rollback named | [production] | **Done** [two-browser E2E] [production]: live on `660896d`, gate green on `ee801fa`, rollback `2b3941d`, `/api/version` serves A7.7 |
| K3-102 | Public pre-release v0.1.0-beta.37 | APK + SHA-256 match the build; notes list the limits | [production] | **Done** [production]: published, downloaded asset hashes to `77afdeec…7348` |
| K3-103 | Landing download | button, version and SHA-256 live; install guide works on a fresh phone | [production] [physical device] | Page **done** [production] (`d22283b`); fresh-phone install **awaiting a second phone** (the owner's phone has real data and is not wiped) |
| K3-104 | Re-measure message timing on A7.7 | 5 each way, median and worst | [physical device] [production] | **Partly done** [physical device] [production] 2026-11-30: web→phone 5 messages median 1.62 s, worst 1.74 s (in-browser timer). Phone→web: web received ≤3.0 s after the tap command; exact timing needs a receipt log line (my tap and screen reads add up to ~2.5 s). |
| K3-105 | 5-call test, same Wi-Fi | 5/5 connect, Answer→Connected reported | [physical device] | **Done** [physical device] [production]: 5/5 on B9 at 3 s; 5/5 on A7.8 at 3.5/4/3/4/4 s (owner count), web 2–4 s. |
| K3-106 | TURN + calls off the home network | relay mints credentials; ≥3/3 calls connect from another network | [physical device] [production] | **Parked**: TURN built but off (Cloudflare needs a card). "Always relay calls" hidden until a TURN server exists (`6be888b`, web `5a2811c`). 5-call mobile-data test queued for when a SIM with data is available. |

## E2: Speed: feels instant (4–5 days)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-201 | Message send path (3.3 s tap → web received) | send→received under 1 s with both online; stage timings logged | [physical device] [production] | **Done** [physical device] [production], built in Android `334a588` (A7.8, not yet released): tap→relay stored median 0.48 s; tap→Delivered 0.95/0.90/0.86/0.69/1.05 s (median 0.90 s). The cause was the Delivered mark waiting 0.5–1.4 s for the main lock behind the introduction check. Web→phone: median 1.62 s. |
| K3-202 | Composer usable before the room is joined | type and send at once; "Sending…" flushes on join; no lost or duplicated message | [unit test] [physical device] | **Done** [unit test] [physical device] 2026-11-30: the owner pressed Send within ~1 s of opening; "Sending…" then sent once. |
| K3-203 | Call connect under 5 s | web prepares media and the offer while ringing; 5/5 under 5 s same Wi-Fi | [physical device] | **Done** [unit test] [physical device] [production]: released in B9 (`02211f4`); 5/5 calls connected about 3 s from Answer. |
| K3-204 | Unlock→connected under 1.5 s | parallel joins and proof prefetch; measured (2.1 s now, was 4.7 s) | [physical device] | **Done** [physical device] [production]: A7.8 RC 1.66 / 1.61 / 1.42 s unlock→connected (was 4.7 s). |
| K3-205 | Chat-screen split (2,500-line screen) | no frame over 32 ms opening a chat; <5% janky frames | [physical device] | **Compile fix done, target not met**: `b61a345` splits the screen into separately compiled sections (main method 31,412 → 9,212 code units); the "compiler instruction limit" warning is gone [physical device]. A8-rc1: 12.7% / 13.7% / 13.2% janky, 37–41 frames >32 ms (was ~21%) [physical device]. Trace: 5 long frames per 3 opens (was 12), worst 51 ms (was 128), each split across recomposition 17–30 ms, layout 13–28 ms (text layout of ~166 bubbles) and draw 16–31 ms. Next: keep the chat list composed under the chat; precomputed text layout for bubbles. |
| K3-206 | Web loading bug ("Needs attention" after reload, chat won't open) | reload opens the chat directly; E2E test | [two-browser E2E] | **Done** [unit test] [two-browser E2E] (`e0911e5`; new spec red before the fix, green after; added to the gate). Not yet released. |
| K3-207 | Delivered receipt without a full history reload (A7.7) | Delivered within 1 s of the web accepting | [physical device] | **Done** with K3-201: Delivered is now under 0.2 s after the receipt arrives. |

## E3: Safety: never lose data (5–6 days, Opus)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-301 | Vault safety net before any migration | encrypted snapshot, verified readable, kept until a later launch confirms; restore path tested | [unit test] [physical device] | **Done** [unit test] [physical device, test-ID build] 2026-11-30: `VaultSnapshotDeviceTest` passed 4/4 runs; real app untouched. |
| K3-302 | Lock-mode switch on a separate test-ID build | switch with writes in flight loses nothing (both directions) | [physical device] | **Done** [physical device, test-ID build] 2026-11-30. The test first found a real bug: a write in flight landed sealed with the old key, and the switch's check caught it (nothing lost). Fixed in `2608cbb` (writes fail closed for the whole switch, in-flight writes drain, leftovers resealed); then 3/3 passes, every acknowledged write read back, nothing unreadable. |
| K3-303 | Backup v1: 24-word recovery key, identity kit, encrypted history export | spec + fixtures shared web/Kotlin, then build | [unit test] | **Done** [unit test] [build only] (Android export; fixtures from an independent implementation): `0f14209` + independent-check fixes `(see K3-308)`. Device round-trip and owner back-up queued. |
| K3-304 | Restore flow | restore on a wiped (test) phone; contacts stay checked; sessions fresh | [physical device] | **Built, ships with K3-307 sending**: restore hidden until then; one-transaction restore inside the safety copy. Lost-phone drill queued. |
| K3-305 | Lost-phone drill and docs | drill passes; plain-language "what is never recoverable" | [physical device] | To do |
| K3-306 | Why 2 stored messages never decrypted (quarantined 2026-11-29) | root cause found or ruled out from code and logs; regression test | [unit test] | **Done (likely cause, not provable)** [read code] [unit test]: both failed at decrypt of a normal (type 1) Olm message on the existing session, so not a new session's pre-key message (that would be "session-renewal-not-authorized"). Most likely the sender started a new session whose pre-key message never reached the phone or was refused, so its later normal messages can't open with the phone's older session. Type 1 messages carry no session id, and the ciphertexts are gone, so it can't be proven. Protection: the quarantine and its web/Android tests. Follow-up idea (E5): a "session reset" notice so the sender re-establishes. |
| K3-307 | Session repair (Opus) | when a message can't be decrypted because a session's first message never arrived, the receiver sends a content-free "re-establish" signal, the sender starts a fresh session and resends its undelivered messages; identity changes still go to the owner for checking; rate-limited; tested with a dropped first message on web and Android | [unit test] [two-browser E2E] | **In progress.** Approved 2026-11-30 with limits: same checked, unchanged identity key only (else identity-change check); window ≤5 min after an undecryptable message; max 3 repairs per contact per hour; reader-first relay event; quiet "Secure session renewed" note, no badge change.
| K3-308 | Session repair: turn on (Opus) | owner rule 2026-12-01: the repair request must be AUTHENTICATED before it is enabled (sent inside the existing encrypted session, or signed with the checked identity key), with a test that an unauthenticated request is ignored. Also before switching on: honouring keeps the old session for inbound messages and sends a content-free first message on the fresh session; a real-crypto test that a pre-key from a different identity key is refused; repository-level tests for arming and honouring; a relay forwarding test; then sendRequests + honourRequests on, both clients, same release; Backup restore appears | [unit test] [two-browser E2E] [physical device] | To do |
**Step 1 built** [unit test] [integration test]: relay `session-repair-request` / `mux-session-repair-request` (relay:signal proof, room owner), forwards content-free `session-repair-requested` / `mux-session-repair-requested`, stores nothing, relay cap 6/hour per sender per room.
**Next, per client (web and Android):**
(a) understand the incoming request: discard the outbound session, start a fresh pre-key session, and re-encrypt undelivered or quarantined messages from local history, not from the old ciphertext;
(b) on quarantine, if the limit allows, arm a 5-minute window and send the request;
(c) during the window, accept a replacing pre-key session only from the pinned, unchanged identity key;
(d) show the quiet note.
Release order: relay + (a) and (c) first (reader-first), then (b) one release later. Tests: dropped first message → repaired; different key → refused; rate limit. Earlier note: | the repair must accept a new pre-key session without the manual "session renewal" step (auto-armed for a few minutes after an undecryptable message, same pinned identity key only; a different key still goes to an identity-change check). It also needs a new content-free relay event, which ships reader-first (relay, then web and Android). |

## E4: UI U2: WhatsApp-level friendliness (6–8 days)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-401 | U2 design proposal (HTML, Slate Trust style) | chat, contacts, settings, calls, onboarding; motion timings; owner picks | owner pick | **Done**: v2 picks in `docs/design/U2-decisions.md`. |
| K3-402 | Chat screen: bubbles, date separators, ticks, attachments, empty states | matches the pick; <5% jank | [physical device] | **Built** [unit test] [build only]: type scale, bars, chat list, header, mute dialog, wallpaper, call notes; jank target open (K3-205). |
| K3-403 | Contacts: A–Z, search, invite, checked badge, local photos | — | [physical device] | **Built** [unit test] [build only]: A–Z, search, + beside ⋯, checked badge, avatars AV2-A; owner look-over queued. |
| K3-404 | Settings: profile card, icons, every real setting | no dead rows | [physical device] | **Built** [unit test] [build only]: ST-A overview + pages, every existing setting kept. |
| K3-405 | Call history (U1b), vault-only | removing a contact clears its calls; call back only checked contacts | [unit test] [physical device] | **Done** [unit test] [physical device] [production] 2026-12-01: calls now tracked for the whole process (`90d4349`; calls ending after the Activity was gone were lost); RC11 call 0:27 shown in Calls (Today, call back), Missed empty, and "Call ended · 0:27" visible in the chat (`7a5c26d`). |
| K3-406 | Onboarding for family: invite + "They match" explained simply (Bangla/English) | a new user finishes without help | [physical device] | To do |
| K3-407 | Web equivalents (U1c) | parity with Android for the above | [two-browser E2E] | To do |

## E7: Domain and web trust (2 days, needs decision)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-701 | Choose and buy the domain | owner's decision | — | Blocked on owner |
| K3-702 | Move relay + web to the domain before web users exist | DNS, TLS, Android base URL (new APK + update channel), plan; Render kept as rollback | [production] | To do |
| K3-703 | Web client on its own origin with a published build hash | hash shown in Settings > About | [production] | To do |

## E8: Privacy and metadata (2 days, Opus)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-801 | Metadata check: what the relay, logs and DB keep | a "who knows what" table that matches reality | [read code] [production] | To do |
| K3-802 | No IP logging; TTL deletion of rooms/devices/links | — | [integration test] | To do |
| K3-803 | "Always relay calls" verified with TURN | — | [physical device] | Blocked by K3-106 |
| K3-804 | Privacy policy + USER_PRIVACY_GUIDE in plain words | linked from the landing page | — | To do |

## E5: Messaging parity (5–7 days)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-501 | Schema v2 + padding, reader-first | fixtures shared web/Kotlin; unknown kinds fall back | [unit test] | To do |
| K3-502 | Replies | cross-client | [physical device] | To do |
| K3-503 | Reactions | cross-client | [physical device] | To do |
| K3-504 | Voice notes (60 s) | round trip | [physical device] | To do |
| K3-505 | Delete for everyone / edit (optional) | — | [physical device] | To do |
| K3-506 | Android mid-call mic-loss notice | — | [physical device] | To do |

## E6: Scale: more than 8 chats (4–5 days, Opus)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-601 | Close the multiplexed reconnect gap | mux specs green | [two-browser E2E] | To do |
| K3-602 | Android multiplexed client (one socket) | 15 contacts work | [physical device] | To do |
| K3-603 | Production rollout behind a flag | 7 days clean, rollback rehearsed | [production] | To do |

## E9: Ops and release quality (2–3 days)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-901 | Replace firebase-admin with the direct FCM HTTP API | 0 moderate audit findings | [integration test] | To do |
| K3-902 | Identifier-free monitoring + metrics token | UptimeRobot (owner, every 5 min) + metrics token set | [production] | Partly done: UptimeRobot by owner; metrics token not set |
| K3-903 | Docs trimmed to ~10 living files, rest archived; SECURITY.md | — | — | To do |
| K3-904 | Release-key ceremony + offline copy; 2FA on all accounts | written checklist done | — | To do (owner actions) |
| K3-905 | Hosting decision: stay Free / Starter / Oracle VM | decision + migration rehearsal if moving | [production] | Blocked on owner (move-db.ps1 now proven for the DB) |
| K3-906 | Delete the test accounts and the Mumbai cluster | after the owner's OK; Mumbai not before 2026-12-07 | [production] | Waiting (ask on 2026-12-07) |

## E10: Groups (v1.0) (7–10 days, Opus)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-1001 | Group design: pairwise fan-out ≤12, signed membership log | design approved by the owner | owner | To do |
| K3-1002 | Create, add, leave, remove | membership verified locally | [unit test] | To do |
| K3-1003 | Group messages + attachments (encrypt once, fan out the key) | — | [physical device] | To do |
| K3-1004 | Group check rule ("3 of 5 checked"; files need all checked) | — | [physical device] | To do |

## E12: Notifications and answering (4–6 days, Opus)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-1201 | Lock screen shows "Name sent a message" | name from a local cache on the phone (never in the push); no text on a locked phone | [physical device] | To do |
| K3-1202 | Unlocked phone: full WhatsApp-style preview, decrypted on the device, plus Reply | preview only after local decryption from a checked contact; Reply sends end-to-end encrypted | [physical device] | To do |
| K3-1203 | Setting: names only / full preview | default names only; stored locally | [unit test] [physical device] | To do |
| K3-1204 | Push stays content-free | relay payload has no name, text or sender id; guard test on the relay | [integration test] | To do |
| K3-1205 | Answer calls from CHECKED, unchanged contacts without unlocking, via a call-only key | the call-only key opens nothing but call signalling; the message vault stays locked; guard tests that messages, contacts and history cannot be read with it | [unit test] [physical device] | To do |

## E13: Safety location (design only; owner decides after reading)
| ID | Story | Acceptance | Evidence | Status |
|---|---|---|---|---|
| K3-1301 | Design: opt-in, time-limited, end-to-end encrypted live location with chosen checked contacts | written design with the privacy trade-offs (what the relay sees, battery, stop rules) | owner reads it | To do |
| K3-1302 | Design: offline store-and-forward trail | trail encrypted on the phone; sent when back online; deleted after the time limit | owner reads it | To do |
| K3-1303 | Design: optional emergency SMS with encrypted location | what an SMS can and cannot protect, said plainly; who can open the link | owner reads it | To do |

## Drift from the design plan (2026-12-01)
Where the product today differs from the plan this backlog came from, and where each fix sits in the order:
| Drift | Today | Plan | Fix (order) |
|---|---|---|---|
| Domain | relay and web on k3ncrypt.onrender.com | own domain before web users exist | K3-701/702, blocked on the owner's domain choice; must come before family uses the web app |
| Web client origin | web app served from the relay's origin; no published build hash | own origin, build hash shown in Settings › About | K3-703, right after the domain |
| Android connections | one socket per chat; 8 chats at once at most | one multiplexed socket | K3-601/602/603 (E6), after backup and K3-307 sending |
| Relay metadata | IP logging and TTL deletion not yet checked against reality | "who knows what" table; no IP logs; TTL deletion | K3-801/802 (E8), next after E6 |
| Calls off the home network | TURN built but off (Cloudflare needs a card) | TURN for strict networks; "Always relay calls" | K3-106 / K3-803, when a TURN provider without a card or a small VM is chosen |
| Push provider | firebase-admin library on the relay | direct FCM HTTP API | K3-901 (E9) |
| Backup | Android only (v1) | both clients | web backup after E12 |
| Session repair | reader-first: requests not yet sent | automatic repair on | turn sendRequests on in the next release (both clients) |
| Presence ("Active now") | not built | opt-in, end-to-end encrypted, never stored | after K3-501 schema v2 (needs a new message kind, reader-first) |
| Outside security check | none yet | independent assessment before wider release | K3-1101 (E11), last |

## E11: Before wider release (external)
| ID | Story | Acceptance | Status |
|---|---|---|---|
| K3-1101 | Independent security assessment (university / Matrix community / public "break it") | written findings closed | To do |
| K3-1102 | Wider-release checklist from the design document §8 | all boxes ticked | To do |

---

## Changes from the advisor's draft (2026-11-30)
1. **Status column added**; E1 statuses set from production: K3-101 and K3-102 Done, K3-103 page Done.
2. **K3-103:** "works on a fresh phone" needs a second phone. The owner's phone holds real data and is never wiped.
3. **K3-104:** web→phone timing depends on K3-206; the web test client can't open its chat after a reload.
4. **K3-106:** the owner has no mobile data, so "mobile-data calls" becomes "calls from another network". It also needs the two Cloudflare values in Render first.
5. **K3-203:** "≤1 round trip per signal" is already live (B7): 1 between phones, 2 between web and phone. The open work is the web preparing media and its offer while ringing.
6. **K3-204:** baseline updated to 2.1 s (was 4.7 s before the Singapore database).
7. **K3-207 added:** the Delivered receipt fix in A7.7 needs its own phone check.
8. **K3-302, K3-304:** need a test-ID build (or a second phone). Enabling app lock needs the owner's fingerprint.
9. **K3-306:** the two ciphertexts were permanently rejected and are gone, so this is analysis only.
10. **K3-702:** a domain move also needs a new APK base URL, pushed through the update channel.
11. **K3-902, K3-905, K3-906:** UptimeRobot is done by the owner; the database move tooling is proven; Mumbai stays until at least 2026-12-07.
12. **E1–E3 estimates** raised by one day each for the phone-queue round trips. Wording adjusted to the public repo's pre-push word list.
