# Backup v1 (K3-303 / K3-304) — spec

Status: spec + fixtures + Android build (2026-12-01). Web: export is implemented (2026-12-02, see "Web export" below); web restore stays hidden until K3-308.

## What the person gets
- **A recovery key of 24 words**, created once on the phone from the system random generator. It is never derived from the passphrase, the phone PIN or anything typed. Shown once; the person writes it down; the app asks for 3 of the words back before it counts as saved.
- **An identity kit** (`k3ncrypt-identity-kit-YYYYMMDD-HHmmss.k3b`, a new file each time; an existing file is never opened for writing): the account and device identity, the pinned contacts and their checked state. It is small and changes rarely.
- **An encrypted history export** (`k3ncrypt-history-YYYYMMDD-HHmmss.k3b`): messages, call history, nicknames, mutes and unread counts.
- Both files go to a **folder the person chooses** (Android's folder picker). The app never uploads them. Nothing goes to K3NCRYPT servers.
- **Restore on a fresh install**: "Restore from backup" on the welcome screen. Pick the folder, type the 24 words, then the identity kit and the newest history file are restored. Contacts are still checked (same identity keys), and sessions are fresh (see below).

## Never recoverable (shown in plain words in Settings › Backup)
1. Messages and calls after the last history export.
2. Anything, if both the 24 words and the backup files are lost. Nobody, including K3NCRYPT, can open a backup without the words.
3. Files people sent you (only the encrypted link is kept; the file itself expires on the server after 1, 3 or 7 days, as the sender chose).
4. Messages that were still waiting to be sent when the backup was made (they are not resent after a restore, to avoid duplicates; they come back marked Failed).
5. Your app lock, fingerprint and screenshot settings (set them again on the new phone).

## Format (fixtures in `android/app/src/test/resources/backup-v1/`)
- **Words**: a fixed list of 256 words (`BackupWords.kt`, unique, 4–8 letters, the first 4 letters of each word are unique). 23 words carry 184 random bits; the 24th word is a checksum: byte 0 of SHA-256 over the 23 entropy bytes. Most typos are caught at once; about 1 in 256 passes the checksum and is then refused by the file's authentication (GCM), so a wrong word never opens a backup.
- **Key**: `archiveKey = HKDF-SHA256(ikm = 23 entropy bytes, salt = "K3NCRYPT/backup/v1", info = "archive-key", 32 bytes)`. No slow KDF is needed: the input is 184 random bits, not a password.
- **File**: `"K3B1"` magic ‖ 1-byte kind (1 = identity kit, 2 = history) ‖ 12-byte random nonce ‖ AES-256-GCM(archiveKey, nonce, plaintext, aad = magic ‖ kind). The plaintext is UTF-8 JSON: `{ "version": 1, "kind": "...", "createdAt": ms, "records": [ { "ns": "...", "id": "...", "v": base64url } ] }`.
- **Records**: the vault records opened with the phone's Keystore key, then sealed again under the archive key. On restore they are sealed with the new phone's Keystore key. Raw Keystore material never leaves the phone.

| Kit (identity) | History | Never exported |
|---|---|---|
| account, pickle-key, identity-checkpoint (active only, without its `bootstrap` part), profile, profile-published-v1, conversation, conversation-active, contact-verification-v1, contact-nickname, room-message-floor-v1, conversation-removed-v1, removal-outbox-v1, join-introduction-v2 (only `ESTABLISHED`, reduced to `clientId`, `state`, `relayId: "restored"`) | message, outbound-message, outbound-delivery-state-v1, inbound-digest, inbound-envelope-id-v1, inbound-delivery, join-introduction-seen-v1, room-event-v1, product-call-history, product-muted-chats, product-muted-until, product-unread | session, session-archive, session-renewal-arm, session-repair-state, outbox, outbound-relay-id-v1, inbound-failure-v1, push-token, prekey-publication, routing-prekey-renewal-v1, lifecycle, vault-snapshot-v1, unlock-grace-v1, ui-chat-list, local-invitation-v2, invitation-dismissed-v1 |

**Same person after a restore (ADR 0010 Amendment C1 a).** `identity-checkpoint/local` says which account and device this is.
Export fails with a clear text, and writes no file, when there is no active checkpoint, the account does not open with its
pickle key, or a chat has no address or proof. Before a restore writes anything, the same checks run and the account's
fingerprint must equal `deviceIdentityReference`. For each `conversation` the restore writes
`prekey-publication/<deviceIdentityReference>:<conversationId>` = `{state: "published", address: localRoutingId, renewalProof: routingProof}`,
so opening a chat does not publish a new address. `state` and `address` were listed in the kit before, but no code ever wrote them.

**Waiting messages.** The outbox is never exported. A message that was still waiting is written to the history as `failed`.

**Older kits** (Android beta.55 and before) have no `identity-checkpoint`. They are recognised and refused; nothing is changed.
A kit that cannot be used never hides an older usable one in the same folder. `backup-key-v1/last-account-export` equals
`last-export` when the last backup is the new kind.

**Who can act as you:** anyone with both the kit file and the 24 words. The server cannot lock out a lost phone yet.

## Sessions are fresh after a restore
Olm sessions are never exported (owner rule). After the records are restored:
1. The phone publishes a **fresh pre-key set** (new one-time keys), replacing the old ones. Contacts can only start sessions with keys this restored account really holds. The marker `backup-key-v1/restored-account` makes sure that keys the old phone may have published are not offered again; it is removed when the first new key set is saved. If the relay does not replace the keys, no repair request is sent. Until the contact answers, the restored phone starts no session of its own.
2. It sends a **K3-307 repair request** to each contact (content-free). A checked contact's phone honours it: it drops its old session and starts a fresh pre-key session, signed by the same identity key the restored phone already has pinned, so it is accepted as a first session.
3. The chat shows the quiet "Secure session renewed" note. Checked status never changes.
4. **Dependency:** restore needs K3-307 *sending* switched on. It ships in the same release that turns `sendRequests` on, after the reader-first release.

## Safety
- Showing the words, making a key and exporting each need the phone's fingerprint or screen lock again (an unlocked phone in someone else's hand is not enough). The words screen and the restore form are never captured; word fields use no autocorrect or keyboard learning.
- A new key is kept only in memory until the person types back 3 of its words; leaving the page discards it.
- "Restore from backup" appears only in the release that turns K3-307 requests on (a restored phone needs them for fresh sessions).
- Restore writes everything (records, the archive key, the "ask for fresh sessions" marker) in one transaction inside the safety copy; an unreadable result is rolled back; a failed rollback is reported, never hidden.
- **Before restore**, the vault safety copy (`VaultSnapshot`, K3-301) is taken and verified. If any step fails, the vault is put back from it.
- Restore is refused if the vault already holds an identity (no silent overwrite).
- The archive is authenticated (GCM). The kind byte and the magic are in the AAD; a history file cannot be passed off as a kit.
- The archive key is kept on the phone only as a Keystore-sealed vault record (`backup-key-v1`), so later exports need no words. "Create a new recovery key" replaces it; older backups then need the old words, so the dates of the last backup are removed in the same transaction.

## Web export (2026-12-02)
- **Same file format**, byte for byte: same 256 words, checksum, HKDF archive key, `K3B1` header, AES-256-GCM and JSON layout. Code: `service/src/backup/backupV1.ts`; the Android fixture is copied to `protocol-fixtures/v1/backup-v1.properties` and checked as a known-answer test. `protocol-fixtures/v1/backup-v1-web-history.properties` adds a history vector with several records (empty and binary values), made with Node crypto from a hand-built JSON string, for Android to check later.
- **Web file names**: `k3ncrypt-web-identity-kit-YYYYMMDD-HHMM.k3b` and `k3ncrypt-web-history-YYYYMMDD-HHMM.k3b`, dated in local time. The `web-` part keeps them out of Android's restore lookup.
- **Where**: Settings › Backup. "Back up now" makes both sealed files in memory and offers one Save button per file (one browser download per click, so a blocked second download cannot pass unnoticed). The person then picks both saved files back; only when both are byte for byte the files just made is "Last backup" recorded. Nothing is uploaded.
- **Same safety rules**: the 24 words are random (WebCrypto), shown once, and the key is kept only after 3 words are typed back; showing new words and exporting each ask for the vault passphrase again (checked on a separate, read-only vault handle that is locked at once; the IndexedDB connection it opened is closed; the field is not offered to password managers). The words are never stored; the archive key is kept as the vault record `backup-key-v1`/`archive-key`, beside `backup-key-v1`/`last-export`.
- **A new recovery key clears "Last backup"**: files made under the old key do not count as a backup under the new one ("Not backed up with this key yet").
- **A key that failed to save is never reused**: it is wiped and the person starts again with new words. An all-zero key is refused both when saving it and when sealing.
- **Wiping limits**: byte buffers (entropy, archive key, plain record bytes, the JSON bytes, the pickle key copy) are zeroed after use. JavaScript strings cannot be wiped: the shown words, the typed passphrase and the base64/JSON strings built while sealing stay in memory until garbage collection.
- **Records are the browser vault's own**, opened with the vault key and sealed under the archive key. Their `ns` is the web vault record type with a `web:` prefix, so an Android restore never takes a web record for one of its own namespaces (the record formats differ). The kit also carries `web:pickle-key` (the vodozemac pickle key, as Android's kit carries `pickle-key`): the account pickle cannot be opened without it.

| Kit (identity) | History | Never exported |
|---|---|---|
| vodozemac-account, pickle-key, device-account-binding, product-profile, product-remote-profile, product-session (chats, nicknames, removals), conversation-protocol, contact-identity, contact-trust-reset, room-message-version-floor | product-messages (messages and call events), product-file-details, product-muted-chats, product-unread, modern-seen, modern-seen-m1-v1, modern-seen-room-message-v1, conversation-join-introduction-seen | vodozemac-session, vodozemac-session-index, vodozemac-commit, modern-outbox, modern-publication, modern-inbound-failure-v1, conversation-session-audit, conversation-session-renewal, conversation-session-repair, conversation-join-introduction, device-lifecycle, device-lifecycle-highwater, sync-runtime, recovery-runtime, group-security, application-settings, product-message-quarantine, backup-key-v1, and any type not listed |

- A record type with more than 1000 records stops the export with an error (nothing partial is saved).
- **Restore rule (both platforms)**: a restore refuses a kit made on the other platform and says so; it never silently drops records it does not understand. (The Android-side refusal is tracked separately; web restore is K3-308.)
- Opening an archive and parsing typed words exist only for tests (`service/src/backup/backupV1Open.ts`, not exported from the SDK) until K3-308.

## Not in v1 (follow-ups)
- Automatic scheduled exports (v1 exports when the person taps "Back up now").
- Web restore (hidden until K3-308; web export is implemented).
- Lost-phone drill (K3-304 acceptance on a second phone): queued for the phone.
