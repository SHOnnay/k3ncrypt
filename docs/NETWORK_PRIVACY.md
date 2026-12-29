# Network privacy

## Opening the application

A normal initial page load is expected to contact only:

1. the origin serving the client assets; and
2. the configured K3ncrypt relay in `CHATE2EE_API_URL` for Socket.IO and room REST calls.

There are no runtime Google Fonts, analytics, advertising, third-party avatars, tracking pixels, imgbb, or imgur requests. The dormant plaintext image-upload clients and their HTTP dependencies were removed.

## Calls

Since 2026-11-29 the **connection helper is on by default** (web and Android; it can be turned off in Settings → Calls):

- **STUN (`stun.cloudflare.com:3478`).** Before a call, the device asks Cloudflare for its own public address. Cloudflare learns the device's IP address and when it asked. It does not learn who is called, the room, or anything said.
- **TURN fallback (Cloudflare Realtime TURN, free tier).** If the relay is configured with `K3NCRYPT_TURN_KEY_ID` and `K3NCRYPT_TURN_API_TOKEN`, it mints credentials that last 10 minutes, and only for a device-proven participant on a socket that currently owns the call's room (`call-relay-credentials` / `mux-call-relay-credentials`, a one-time `relay:signal` proof). WebRTC uses TURN only when a direct path fails. Cloudflare then carries the media and learns **both devices' IP addresses, the call's start, length and traffic volume**. Media stays encrypted end to end (DTLS-SRTP), so Cloudflare never hears or sees the call. Without those two values the relay returns no TURN and nothing changes.
- **TURN fallback, static provider (K3-106, ExpressTURN free).** When Cloudflare is not configured, the relay can hand out one fixed TURN login from `K3NCRYPT_TURN_STATIC_URLS`, `K3NCRYPT_TURN_STATIC_USERNAME` and `K3NCRYPT_TURN_STATIC_CREDENTIAL`, on the same authorized path (device-proven participant, current room owner, one-time `relay:signal` proof). If both are configured, Cloudflare is used. ExpressTURN learns the same as Cloudflare above: **both devices' IP addresses, the call's start, length and traffic volume**, never the content. Difference: the login does not expire, so a device that received it once could keep using the account's monthly volume (1,000 GB) outside calls; rotating it means changing the account password and the Render values.
- **"Always relay calls" (off by default).** Media goes only through TURN (`iceTransportPolicy: relay`), so the contact never learns this device's IP address. The TURN provider in use (Cloudflare or the static provider) learns the same as above for every call. On the web, a call that cannot be relayed (no TURN server, no answer from the relay within 6 seconds, or the connection helper is off) stops with a message and never connects directly. The Android app still uses the normal policy in that case, which can show the address; that is to be changed.
- **Helper off.** No STUN or TURN request at all. Calls then connect only when both devices can reach each other directly, usually only on the same network.

Builds can still set `CHATE2EE_ICE_SERVERS` (always used) as below.

Operators may configure:

```dotenv
CHATE2EE_ICE_SERVERS=[{"urls":["turns:turn.example.org:5349"],"username":"user","credential":"secret"}]
CHATE2EE_ICE_TRANSPORT_POLICY=relay
```

`relay` prevents direct host/server-reflexive candidates from being used, but the chosen TURN operator can observe call timing, IP addresses, and traffic volume. `all` may expose network candidates to the peer and configured ICE services. WebRTC media remains protected by DTLS-SRTP, but traffic metadata is not hidden.

## Server-side endpoints

When configured, the server contacts its MongoDB endpoint. Package installation, tests, and documentation browsing may contact package registries or documentation hosts; those are development operations, not application runtime behavior.

## Relay-visible metadata

The relay can observe source IP, connection and room timing, room UUID, temporary routing UUID, Socket.IO connection, event class, encrypted-envelope size, order, and delivery acknowledgement. It can drop, delay, duplicate, or reorder traffic. K3ncrypt does not currently provide traffic padding, anonymous routing, durable private mailboxes, or resistance to relay traffic analysis.

## Invitation privacy

The secret is in the URL fragment, which is normally excluded from HTTP requests. It can still be exposed through browser history/sync, clipboard managers, screenshots, extensions, screen sharing, or accidental link handling. Invitations should be shared only over a trusted channel.

