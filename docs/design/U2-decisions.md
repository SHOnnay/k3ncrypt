# U2 decisions (owner picks, 2026-11-30)

Source: `Desktop/K3NCRYPT-U2-v2-proposal.html` plus the owner's reply. This file is the build spec; where it differs from the proposal, this file wins.

| Area | Pick | Owner changes |
|---|---|---|
| Typography | T-A: Fraunces for display, titles and header names; Inter for the rest | — |
| Bars | BAR-A: tonal bars, edge-to-edge with insets, no blur | — |
| Chat list rows | DV-B inset hairline | Lower the divider opacity further; it must not read as "stairs" |
| Checked mark | — | **Checked contacts show nothing in Chats.** Only *not checked* contacts get a quiet marker. Contacts keeps the green check (owner likes it there). |
| Avatars | open | All three options read as generic. Needs a new, more branded design: round 2 (see below) |
| Search | SR-A: expands in place | Search covers **contacts as well as messages** (not only "in chat") |
| Wallpaper | WP-A Mark pattern | — |
| Mute dialog | As designed (8 hours / 1 week / Always, Cancel/OK, tap outside closes) | — |
| Call audio | AU-A | Add an explicit **Loudspeaker** control; the route picker stays for a headset/Bluetooth |
| Call layout | CL-A labelled row, big End below | — |
| Contacts | CT-A | "Invite someone" moves to a **+ button beside the ⋯** in the top bar (no invite card in the list) |
| Calls tab | CA-A grouped by day | Add a **Missed** filter |
| Settings | ST-A coloured tonal tiles | — |
| Boot | BT-A Mark in motion | The animation is the **first thing after the fingerprint**; the chat list must not flash before it. The animation covers the vault load and the first chat-list frame. |
| Motion | MO-A keep 280/250/150/200 ms | — |
| Themes | Light, Dark, Bugged | Bugged later (after the main U2); BG palette choice deferred until then |
| Language | — | **Bengali is not the default**: follow the phone's language, English otherwise |

## Avatar round 2 (to design and show before building avatars)
Ideas to try: brand-gradient tile clipped by a Mark arc; initials in Fraunces on a deep tonal field with a hairline Mark ring; two-letter monogram with a duotone from the brand palette. Show 3 at real size in the list and the header, light and dark.

## Build order
Android first: type scale and tokens → bars and insets → chat list → chat (header presence placeholder hidden until presence ships, wallpaper, mute dialog, "Call ended" note) → call screen → contacts → calls tab (history: K3-405) → settings and appearance → search → boot. Then web. Then re-measure jank and queue phone checks.

Presence ("Active now") needs a protocol change (E2E to contact only, off unless both enable). It ships reader-first and separately from the visual build.
