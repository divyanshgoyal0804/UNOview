# UNOview web design system

The client app is a tool people use to look at cameras. Video is the hero; everything else is quiet chrome that gets out of its way. Customers are shop owners, office managers, warehouse and society staff, most of them on a phone, often at night. Administrators work on a desktop.

Mode: **Operate** (task-focused product UI). Brand lives in precise details, not in decoration.

## Principles

1. **Video first.** Pictures sit on true black and get the most area. Chrome is dark graphite and never competes with the footage.
2. **Colour is state, and only state.** Neutrals are near-grey. The one interaction accent (periwinkle) is a hue that no status uses. Every status colour comes with a distinct icon shape and a text label, so nothing relies on colour alone.
3. **Phone first for the customer.** Touch targets are at least 44 px below 640 px wide. Bottom navigation replaces the sidebar. Dense admin tables become card lists.
4. **Dark by default.** CCTV is watched at night and on wall displays. There is no light theme; the token set is flat so one could be added by redefining the `@theme` values, but nothing in the product needs it today.
5. **No decoration that carries no information.** No gradients except the scrim that keeps text readable over video, no glows, no icon-in-circle cards.

## Tokens

Defined once in `src/index.css` under `@theme`. Tailwind generates the utilities (`bg-panel`, `text-muted`, `border-line`...).

### Surfaces (darkest to lightest)

| Token | Value | Use |
| --- | --- | --- |
| `canvas` | `#0d0f12` | App background, input fill, PWA theme/background colour |
| `panel` | `#14171b` | Sidebar, bottom nav, cards, toolbars |
| `raised` | `#1c2025` | Buttons, selected rows, chips |
| `hover` | `#242930` | Hover/pressed state of raised things |
| `line` | `#292e35` | Borders, dividers |
| `line-strong` | `#3b414a` | Hovered borders, slider tracks, grab handles |
| (video) | `#000` / `#0a0c0f` | Video wall, empty or errored tile |

### Text

| Token | Value | Use |
| --- | --- | --- |
| `ink` | `#eef0f3` | Primary text |
| `muted` | `#a5adb8` | Labels, descriptions (AA on every surface) |
| `faint` | `#7d8693` | Tertiary hints only; never for anything required to act |

### Accent

`accent #8e9dff` (periwinkle), `accent-strong #aab5ff` (hover), `accent-ink #0c1033` (text on accent). Used for: primary buttons, links, focus ring, selected tile outline, active navigation, recorded spans on the timeline.

### Status

| Token | Value | Glyph (`<Dot tone>`) | Label examples |
| --- | --- | --- | --- |
| `live` | `#46d28a` | filled dot inside a ring | Live, Online |
| `rec` | `#ff5a5f` | solid disc | Recorded |
| `off` | `#ff9566` | ring with a slash | Offline, No signal |
| `warn` | `#ffc24b` | outlined triangle | Reconnecting, Sign-in rejected, Error |
| `alert` | `#ff4778` | solid triangle with "!" | Critical alert (reserved for incident alerts) |
| `idle` (faint) | | hollow ring | Not checked, Stopped |
| `accent` | | dashed ring | Connecting, Playback |

Rules: a status never appears as a bare coloured dot. Lists that show only a glyph add an `sr-only` label; video chips always print the word. Over video, status sits in an `.osd-chip` (72 % black, blurred) so it reads on a white frame.

### Radius, shadow, motion

- Radius: `sm 6` (chips, code), `md 10` (buttons, inputs, list groups), `lg 16` (panels, dialogs, sheets). Pill radii are not used.
- Shadow: one elevation, `shadow-pop`, for dialogs, sheets and the fullscreen PTZ panel. Surfaces otherwise rely on borders.
- Motion: 150-220 ms, ease-out. Used only for responses to input (sheet slide-in, hover colour, controls fading in over video). The recording indicator pulses slowly. `prefers-reduced-motion` collapses all of it.

## Typography

One family: **Geist Variable** (OFL), self-hosted through `@fontsource-variable/geist`, weights 100-900 in one file. Chosen over the previous IBM Plex Sans for cleaner numerals and a more contemporary feel at small sizes; it has true tabular figures, which matter for timecodes and addresses. Fallback stack is the system UI font. No external font requests.

| Role | Size / weight | Class |
| --- | --- | --- |
| Page title | 24 / 600, tight tracking | `text-2xl font-semibold tracking-tight` |
| Timecode (playback) | 30 / 600, tabular | `text-3xl font-semibold tabular` |
| Section heading | 18 / 600 | `text-lg font-semibold` |
| Body | 15 px on phones, 14 px from 640 px up | inherited from `body` |
| Label, button | 14 / 500 | `text-sm font-medium` |
| Caption, hint, chip | 12 / 400-500 | `text-xs` |

Inputs are 16 px on phones so iOS does not zoom when they take focus. Line length is capped by `max-w-2xl` on descriptions; `text-wrap: balance` on headings, `pretty` on paragraphs. Use `.tabular` for any number that changes or aligns (times, counts, addresses). Sentence case everywhere; no all-caps labels.

## Spacing and layout

4 px base unit; Tailwind scale. Page gutter is 16 px on phones and 24 px from 640 px up. Vertical rhythm inside pages: 24 px between sections, 12-16 px inside them. Cards are `rounded-lg border border-line bg-panel`; they are used for groups of related controls or data, not as a default wrapper for everything.

Breakpoints:

- under 640 px: bottom navigation (Live, Playback, Alerts, More), content scrolls, video is full-bleed.
- 640-1023 px: icon-only sidebar rail (72 px).
- 1024 px and up: full sidebar (232 px). Live gets a camera/PTZ column (288 px) next to the wall.

Live page order on a phone: toolbar, wall (one large picture by default), PTZ (collapsible), camera list. On desktop the list and PTZ live in the left column.

## Components

All shared pieces are in `src/components/ui.tsx`, `icons.tsx`, `VideoTile.tsx`, `PtzControls.tsx`, `Shell.tsx`.

- **Button** (`primary | secondary | ghost | danger`, `busy`): 44 px tall on touch, 36 px with a mouse. Exactly one primary per view region. Labels are verbs ("Save settings").
- **Input / Select / Field**: 44 px (36 px desktop), accent border plus a soft ring on focus, label above, hint or error below. Native `select` with a custom chevron.
- **Segmented**: joined options for layout, stream, timeline zoom. Replaces ad hoc radio groups; 44 px tall on touch.
- **Dot / StatusLabel**: status glyph (see Status). `StatusLabel` pairs it with the word.
- **Panel**: titled card; `flush` removes inner padding for lists and tables.
- **Notice / ErrorNote**: amber / red callouts with an icon. `ErrorNote` is `role="alert"`.
- **Empty**: icon tile, title, one sentence, optional action. Empty states say what will be here and what to do.
- **PageHeader**: title, optional one-line description, actions (wrap on phones).
- **VideoTile**: video plus on-screen display. Top left: state chip. Top right: extra badges, transport. Bottom: name and stream details on a scrim; icon controls bottom right (visible on hover/focus, and always on the selected tile on touch screens). Error state shows the reason and a **Retry** button that restarts the player; the remote-site WebRTC-only error has its own heading. Accepts `fullscreenOverlay`, rendered only while the tile is fullscreen.
- **PtzControls**: 48 px hold-to-move pad, zoom, speed, focus and iris (44 px), presets. **PtzOverlay** wraps it as a collapsed "PTZ" chip bottom left that opens a panel over fullscreen video. Used on the camera page and for the selected tile of a fullscreen wall.
- **Shell**: sidebar (desktop) or bottom navigation plus a "More" sheet (phone). Alerts is a first-class entry.
- **SeverityLabel**: glyph plus word for `info` (hollow ring), `warning` (outlined triangle), `critical` (solid triangle). Used on alert cards, toasts and rule rows.
- **Switch / Chip / CountBadge**: `Switch` is a 44 px touch target around a 40 x 24 track (accent when on; rows also print On/Off). `Chip` is a toggle for multi-select lists and carries a check mark when selected. `CountBadge` is the unread count on the Alerts nav item (neutral ink, never a status colour; the number is the information).
- **Toasts**: new alerts arrive over the live stream at the top of the screen (top right on desktop). Non-critical ones leave after 9 s; critical ones stay until dismissed and use the `alert` border.
- **Alert card**: 16:9 snapshot on true black with severity and repeat-count chips over it, title, camera and time, then status text with Acknowledge / Resolve.
- **GeometryEditor** (rule editor): draws an area (polygon) and a line over a still frame from the camera; 44 px handles, keyboard nudging, direction arrow on the line. Output is normalized 0..1.
- **Timeline** (Playback): 80 px tall on touch, 64 px with a mouse. Recorded spans in accent, hatched where only the recording span is known, white playhead, hover time readout. Labels thin out on phones.

## States

Every interactive element has hover, focus-visible (2 px accent outline, offset 2 px; inputs use border plus ring), active, disabled (`text-faint`, no hover change), and where it can wait, busy (spinner inside the button). Loading uses an inline spinner with text. Errors are specific and say what to do next. Offline devices keep their place in lists, with the `off` glyph and word.

## PWA

`public/manifest.webmanifest` (name UNOview, standalone, `start_url /live`, background and theme colour `#0d0f12`). Icons: `public/icon.svg` (source), `icon-maskable.svg` (full-bleed with the mark in the 72 % safe zone), generated PNGs in `public/icons/` (192, 512, maskable 512) and `public/apple-touch-icon.png` (180). Regenerate with `apps/web/scripts/generate-icons.mjs` (needs `puppeteer-core` and a Chrome binary; not a project dependency). `public/sw.js` is a push-only service worker (no caching, no offline mode), registered after sign-in: it shows alert notifications and focuses/opens `/alerts/<id>` on click.

The mark is a "U" whose counter is a lens, in accent on dark ink.

## Do and don't

Do
- Give video the most room and keep chrome flat and dark.
- Pair every status colour with its glyph and a word.
- Keep touch targets at 44 px or more on phones, especially PTZ and timeline controls.
- Use tokens (`bg-panel`, `text-muted`); extend `@theme` before introducing a new colour.
- Use `.tabular` for changing numbers.

Don't
- Use the accent for status, or a status colour for decoration or selection.
- Put text over video without an `.osd-chip` or the scrim.
- Add cards inside cards, drop shadows on in-page cards, gradient fills or glows.
- Rely on hover for anything a touch user needs.
- Use all caps, em-dash labels, or "click here" copy.
