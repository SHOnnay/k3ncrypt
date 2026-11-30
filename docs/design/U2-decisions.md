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

## Bugged theme (approved 2026-11-30; build after the main U2)
- Source: `Downloads/K3NCRYPT Bugged theme.html` (owner's approved design). Copy it into `docs/design/reference/` when the build starts.
- Build from its screens:
  - palette;
  - fonts: Martian Mono + Spline Sans Mono (bundle as variable fonts);
  - a boot log driven by the real vault-load stages, never fake delays;
  - cursor and accent options;
  - dot-matrix wallpaper.
- Use the real Mark in motion (`K3ncryptMarkLoader`) where the design shows a dot stand-in.

## Avatar round 2 (to design and show before building avatars)
Ideas to try: brand-gradient tile clipped by a Mark arc; initials in Fraunces on a deep tonal field with a hairline Mark ring; two-letter monogram with a duotone from the brand palette. Show 3 at real size in the list and the header, light and dark.

## Build order
Android first: type scale and tokens → bars and insets → chat list → chat (header presence placeholder hidden until presence ships, wallpaper, mute dialog, "Call ended" note) → call screen → contacts → calls tab (history: K3-405) → settings and appearance → search → boot. Then web. Then re-measure jank and queue phone checks.

## Build progress (Android, `android/n1`)
Done, compiled, unit tests green [build only], not yet seen on the phone:
- Android `feat(ui): U2 type scale`: T-A, 7 roles, 12 sp minimum.
- `c0c697c`:
  - edge-to-edge tonal bars;
  - chat list without shields, with faint inset dividers;
  - header: a check icon for checked contacts, a quiet caption for unchecked, the warning pill when the key changed;
  - mute dialog (8 h / 1 week / Always);
  - Contact info insets;
  - a larger logo.
- `5c6a2fd`:
  - Mark wallpaper (one cached 120 dp tile);
  - a boot cover from the unlock until the chat list is usable (no list flash, no minimum time, an 8 s safety limit, call wake drawn above it).

- `d896182`: call screen (Mute, Loudspeaker, a route picker only with a headset or Bluetooth, Camera, Flip, End); a normal end returns to the chat; K3-405 call history in the vault; Calls tab with All / Missed; "Call ended · m:ss" notes in the chat.
- `99c3bab`: Contacts (+ and ⋯ in the top bar, search, A–Z letters); chat wallpaper picker in Settings › Appearance.
- `958a92e`: search over names and message text on this phone (expanding bar, highlighted matches, recent searches kept in memory only).
- Avatar round 2: `Desktop/K3NCRYPT-avatars-round2.html` (AV2-A recommended), waiting for the owner's pick.

- Run of 2026-12-01 (Android, unpushed until the owner pushes):
  - `3de328e` avatars AV2-A (name hue, Mark tile; same on Light and Dark), logo = chat-list avatar size;
  - `01043fc` Settings ST-A (profile card, grouped rows with tonal tiles, switches in place, one page per setting keeping every existing control);
  - `b9b4e41` K3-205 step 2 (chat-open fade read in the draw phase only; list starts at the tail; wallpaper tile cached);
  - `2d7b0cf` Bugged theme (third theme).
- Search SR-A was already complete in `958a92e`.

Not yet:
- presence ("Active now"): protocol change, ships reader-first on its own;
- web U2 (K3-407) and web Bugged;
- wake-only missed calls (app closed) in the call history;
- onboarding cards (language follows the phone; no Bangla copy yet).

Presence ("Active now") needs a protocol change (E2E to contact only, off unless both enable). It ships reader-first and separately from the visual build.
