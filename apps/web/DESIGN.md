# UNOview web design system: "Command center"

UNOview is not a traditional VMS. It is a new-generation AI video and workforce-intelligence product, and the UI should feel like a live command center: edge-to-edge video, a floating dock instead of a sidebar, an AI activity rail that updates by itself, and a command palette (⌘K) that reaches anything. Dark, one vivid accent, glassy overlays.

This file is the spec. Follow it literally when converting a page. Everything here exists in code: tokens in `src/index.css`, primitives in `src/components/ui.tsx` and `wfui.tsx`.

## Principles

1. **Video and live data are the hero.** Pictures sit on true black and get the most area. Chrome floats over the canvas as glass and never competes with footage.
2. **One accent, many neutrals.** Ion cyan (`accent`) means "you can act on this / this is selected". Nothing else uses it. Status colours (`live`, `rec`, `off`, `warn`, `alert`) are semantic only and always come with a glyph shape (`Dot`) and a word. Never colour alone.
3. **Depth by translucency, not by borders and shadows.** Floating things are glass (blurred, 1px inner highlight). In-page things are `surface` cards (quiet gradient + hairline). No drop-shadow stacks on ordinary cards.
4. **Quiet until it matters.** Motion answers input (hover lift, press scale, pop-in popovers) or marks a live arrival (the activity feed). Nothing animates on page load for decoration. `prefers-reduced-motion` collapses all of it.
5. **Reachable.** Every page and entity is one ⌘K away. Everything is keyboard operable with a visible focus ring. Icon buttons carry `aria-label`.
6. **Phone first for customers.** 44px touch targets under 640px, the dock becomes a bottom tab bar, dense tables become card lists.
7. **Dark only.** CCTV is watched at night and on walls. No light theme.

## App shell

`Shell.tsx`: no sidebar.

- **Top bar** (56px, `glass`): logo mark, breadcrumb/page title (from `titleFor` in `components/nav.ts`; pages do NOT need to render their own location), search pill (opens the palette), alerts bell with unread count, account menu (avatar, notifications, sign out).
- **Floating dock** (bottom centre, `glass-strong`, rounded 28px): Live, Playback, People (if the user has a workforce role), Alerts (unread badge), Devices (admins), More. "More" is a menu: Overview, Discovery, Alert rules, Edge logs, Settings (admins), Notifications. Under 640px it becomes a full-width bottom tab bar.
- **Content** scrolls inside `<main>`, which already has `padding-bottom: var(--dock-space)` so nothing hides behind the dock. Pages must not add their own bottom offset and must not use `h-screen`; use `min-h-full` or `h-full`.
- **Navigation model** lives in `components/nav.ts` (`buildNav`, `titleFor`). Add a route there when you add a page; the dock, More menu and palette all follow. Visibility rules (admin-only, workforce role) are encoded there and in `App.tsx`; do not duplicate them in pages.
- **Command palette** (`CommandPalette.tsx`): ⌘K / Ctrl+K anywhere. Searches pages, cameras, employees (when the user has a workforce org). Enter opens. Native `<dialog>` gives the focus trap and Esc.
- **Activity rail** (`ActivityRail.tsx`): newest-first feed of alerts (live stream) and workforce crossings (polled every 10s). Self-contained: drop `<ActivityRail onClose={...} className="..." />` into any layout. It already handles empty, loading, error and "no workforce org".
- **Shared lookups**: `useWfAccess()` (`lib/wfAccess.ts`) returns `{ me, org, workforce, can(perm) }` from one cached `/api/wf/me` call. Use it instead of fetching `/api/wf/me` yourself outside the workforce layout. `usePopover()` (`lib/usePopover.ts`) gives Esc / outside-press closing for custom popovers.

## Tokens

Defined once in `src/index.css` under `@theme`; Tailwind generates `bg-panel`, `text-muted`, `border-line`, `ring-accent/30`, etc. Add tokens there, never raw hex in components (exceptions: the `#ffc4c6` / `#ffdf9f` tinted text inside ErrorNote/Notice).

### Surfaces (darkest to lightest)

| Token | Value | Use |
| --- | --- | --- |
| `canvas` | `#07080c` | App background (with a faint cyan/violet ambient wash on `body`), theme colour |
| `panel` | `#0e1117` | In-page cards (`surface`), tables |
| `raised` | `#161a23` | Selected rows, skeletons, disabled buttons |
| `hover` | `#1f2430` | Hover of raised things |
| `line` | `#232937` | Hairlines, dividers, card edges |
| `line-strong` | `#36405a` | Hovered borders, slider tracks, handles |
| `glass` | `rgb(16 19 27 / .66)` | Top bar, toolbars, rail PTZ card (via `.glass`) |
| `glass-strong` | `rgb(13 16 23 / .86)` | Dock, popovers, dialogs, palette, rail (via `.glass-strong`) |

Inputs fill with `bg-black/30`. Translucent white (`bg-white/[0.06]`, hover `/[0.1]`) is the standard fill for buttons, chips and hover rows on glass.

### Surface classes (in `index.css`)

Use these classes, not hand-rolled blur:

| Class | What | When |
| --- | --- | --- |
| `.surface` | gradient + 1px hairline + top highlight | Ordinary page content: `Panel`, `Stat`, `Table`, cards. |
| `.glass` | blurred translucent + inner highlight | Floating chrome and bars: top bar, `Toolbar`, `GlassCard`. |
| `.glass-strong` | more opaque, blur 30, `shadow-pop` | Things that must stay legible over anything: dock, popovers, dialogs, palette, rail. |
| `.osd-chip` | dark blur chip | Labels over video. |
| `.lift` | hover rises 2px, edge brightens | Clickable cards in grids. |
| `.glow` | accent ring + glow | The single active/selected thing (e.g. selected tile). |
| `.text-gradient` | ink to accent-strong text | A single hero number, at most one per page. |
| `.skeleton` | shimmer block | Use via `<Skeleton className="h-4 w-40" />`. |

Caveat: these classes are unlayered CSS, so they beat Tailwind `bg-*` and `shadow-*` utilities. Do not put `bg-panel` or `shadow-*` on an element that also has `.surface`/`.glass`; wrap it instead. Utilities for layout, spacing, radius, text and `border-*` are unaffected.

### Text

| Token | Value | Use |
| --- | --- | --- |
| `ink` | `#f1f4fa` | Primary text |
| `muted` | `#a9b2c4` | Secondary text, labels, inactive icons. AA on every surface. |
| `faint` | `#8891a6` | Hints, timestamps, placeholders. AA on canvas, panel, raised (not on `hover`, so no faint text on hovered rows; use `muted` there). |

### Accent and status

| Token | Value | Use |
| --- | --- | --- |
| `accent` | `#4fd0ff` | Primary button fill, links, selection, focus ring, active nav, glow |
| `accent-strong` | `#8fe2ff` | Hover of accent, active nav text |
| `accent-ink` | `#021923` | Text on accent fills |
| `glow` | `rgb(79 208 255 / .35)` | Glow colour: `shadow-[0_0_24px_-4px_var(--color-glow)]` |
| `live` | `#3fe08f` | Online, playing |
| `rec` | `#ff5a5f` | Recording, errors, destructive |
| `off` | `#ff9566` | Offline, no signal |
| `warn` | `#ffc24b` | Attention, unrecognised, late |
| `alert` | `#ff4778` | Alerts, critical |

Use `Tag`, `Dot`, `StatusLabel`, `SeverityLabel`, `Badge` for status; never a bare coloured word.

### Radii, shadows, motion

- Radii: `rounded-sm` 8, `rounded-md` 12 (buttons, inputs), `rounded-lg` 16, `rounded-xl` 22 (cards, panels, toolbars), `rounded-2xl` 28 (dialogs, popovers, rail, video wall), `rounded-full` (chips, pills, badges, avatars). Larger things get larger radii; do not use one radius everywhere.
- Shadows: `shadow-pop` (popovers; baked into `.glass-strong`), `shadow-dock`, `shadow-glow`. Ordinary cards have no shadow.
- Easing `--ease-out-quart` for entrances, `--ease-spring` for the switch thumb. Durations 150-250ms (feed arrival 450ms).
- Motion classes: `.pop-in` (popover/menus, 180ms), `.fade-in` (empty states), `.feed-in` (a new item in a live list), `.sheet-in` (bottom sheets/toasts), `.rec-pulse`, press feedback `active:scale-[0.97]` on buttons. Hover lift only on `.lift` cards. Do not add entrance animations to sections or page loads.

## Typography

One family: **Geist Variable** (self-hosted). Editorial scale: big titles are tight and light-footed; body stays small and calm.

| Role | Class |
| --- | --- |
| Page title (`PageHeader`) | `text-[1.75rem] sm:text-[2rem] leading-[1.1] font-semibold tracking-[-0.035em]` |
| Hero number (`Stat`) | `text-[1.75rem] font-semibold tracking-[-0.04em] tabular` |
| Section title (`Section`, dialogs, empty) | `text-lg font-semibold tracking-tight` (empty: `text-xl`) |
| Card title (`Panel`) | `text-sm font-semibold` |
| Body | 15px phone / 14px from 640px, inherited |
| Label / button | `text-sm font-medium` (field labels `text-[13px] font-medium text-muted`) |
| Caption / hint | `text-xs text-muted` or `text-faint` |

`h1-h3` get `letter-spacing: -0.02em` globally. Use `.tabular` for any number that changes or aligns. Sentence case; no all-caps labels, no tiny uppercase eyebrows. Line length capped (`max-w-2xl` on descriptions, `max-w-prose` in `Section`).

## Spacing and layout

4px base. Page gutter `px-4 sm:px-8`. Vertical rhythm: 24px (`space-y-6`) between sections, 12-16px inside. Content max width for reading/forms: `max-w-3xl`; for data pages use the full width. Live/video pages are edge-to-edge with 8px (`p-2`) gutters and 2px tile gaps.

Breakpoints: under 640px tab bar and single column; 640-1023px floating dock, 2 columns; 1024px+ rails and split layouts (`lg:grid-cols-[17rem_1fr]`).

## Primitives (import from `components/ui` and `components/wfui`)

Existing names, props and behaviour are unchanged; only the look changed.

**Actions and inputs**
- `Button` `variant="primary|secondary|ghost|danger"`, `busy`, `ref`. One primary per region. Verb labels ("Save settings"). `BUTTON_BASE`, `linkCls` for link-styled things.
- `Field label hint error` wraps `Input`, `Select`, or any control. Inputs: `inputCls`; toolbar select: `toolbarSelectCls`.
- `Segmented label value options onChange` joined options with a glowing active pill.
- `Switch checked onChange label`, `Chip selected onClick` (pill with check mark), `CountBadge count urgent`.
- `Kbd`: `<Kbd>⌘K</Kbd>`.

**Status**
- `Dot tone` (live, rec, off, warn, alert, idle, accent; each its own shape), `StatusLabel status`, `SeverityLabel severity`, `Badge status` (workforce status), `FreshnessNote`.
- `Tag tone`: tinted pill, `<Tag tone="warn">Late</Tag>`. Counts/labels, not state glyphs.

**Containers**
- `Panel title actions flush`: ordinary card (`surface rounded-xl`). Default for grouped content.
- `GlassCard interactive strong`: floating card over video or busy backgrounds; `interactive` adds `lift` + pointer.
- `Toolbar sticky` + `ToolbarSpacer`: glass filter/action bar. `<Toolbar><Segmented/><Chip/>...<ToolbarSpacer/><Button/></Toolbar>`.
- `Section title description actions layout="stack|split"`: titled block for settings/detail pages. `split` puts the title in a 17rem left column on `lg`.
- `SubNav label items=[{to,label,end?,count?}]`: pill navigation between sibling routes (replaces underline tab strips).
- `Stat label value hint` / `Stats` (responsive grid 2/4/6 columns).
- `Table head rows empty` (scrolls sideways; empty message built in).
- `Dialog title onClose wide` (native `<dialog>`, glass-strong, pop-in).

**People and faces**
- `Avatar name src size="sm|md|lg|xl"`: photo or gradient initials.
- `FaceThumb src alt size="sm|md|lg|xl"`: rounded-square face crop with fallback icon. Wf face URL: `api.url('/events/{id}/faces/0')`.

**Feedback**
- `Loading label`, `Skeleton className`, `Empty icon title action`, `ErrorNote error`, `Notice`, `Resource state` (loading/error/content), `useAction()`, `useData()`, `usePoll()`.
- `PageHeader title description actions`.

## Page conversion guide

Work top to bottom on each page; do not change data fetching, routes or permissions.

1. **Strip chrome the shell now owns.** Remove page-level sidebars, own bottom padding, `h-screen`. The top bar already shows the page name; keep `PageHeader` anyway for the description and actions, but do not repeat breadcrumbs.

2. **Page header.**
```tsx
<PageHeader title="Devices" description="Recorders and cameras on your sites." actions={<Button variant="primary">Add device</Button>} />
<div className="space-y-6 px-4 pb-8 sm:px-8"> ... </div>
```
   Never put `<h1>` anywhere else. Sibling-route pages (workforce sections, settings tabs) put `<SubNav>` between the header and the content inside the same gutter wrapper.

3. **Filter / tool bars.** One `Toolbar` above the list; filters left, actions right.
```tsx
<Toolbar>
  <Segmented label="Status" value={s} onChange={setS} options={...} />
  <Input className="w-56" placeholder="Search" aria-label="Search" />
  <ToolbarSpacer />
  <Button>Export</Button>
</Toolbar>
```
   Multi-select filters use `Chip`. Use `Field` only in forms, not in toolbars.

4. **Card grid vs table.** Use a card grid when each item has a picture or a status you scan visually (cameras, alerts, faces, visitors on a gate): `grid gap-3 sm:grid-cols-2 xl:grid-cols-3`, each card `<GlassCard interactive>` or `<Link className="surface lift rounded-xl ...">`. Use `Table` when items are compared across columns (attendance, reports, logs). Under 640px, render dense tables as a stacked card list (`<ul className="space-y-2 sm:hidden">` plus the table in `hidden sm:block`), or keep `Table` if it has four columns or fewer.

5. **Detail pages.** Header with `PageHeader` (name as title, status `Tag`/`StatusLabel` in the description or actions), then a two-column layout on `lg`: `grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]`: main content as `Panel`s, side column of key facts (`Stat`s, `Avatar`/`FaceThumb` at the top, metadata as `<dl className="space-y-3 text-sm">` with `dt` in `text-muted`). Back link: `<Link className={linkCls}>` with `Icon name="arrowLeft"` above the header.

6. **Forms and settings.** Stack `Section layout="split"` blocks separated by `space-y-10`; each holds a `Panel` containing `Field`s (`space-y-4`, grid `sm:grid-cols-2` for short fields). Toggles: a row with label and hint on the left, `Switch` on the right (`flex items-center justify-between gap-4`). The save row is a `Button variant="primary"` at the bottom of the form (not sticky); show `ErrorNote` above it and "Saved" text/`Tag tone="live"` after success. Destructive actions use `variant="danger"` and a confirming `Dialog`.

7. **Dialogs.** Always `Dialog` from wfui (or its pattern): short title, content, actions right-aligned in `<div className="mt-5 flex justify-end gap-2">` with cancel `ghost` and one `primary`. Never build a custom overlay.

8. **Empty, loading, error.**
   - Loading a page: `<Loading label="Loading devices" />`; a grid/list: 3-6 `Skeleton` blocks shaped like the items.
   - Empty: `<Empty icon="devices" title="No devices yet" action={<Button variant="primary">Add a device</Button>}>One sentence on what will appear here.</Empty>`. Say what to do next.
   - Error: `<ErrorNote error={e} />` plus `<Button onClick={reload}>Try again</Button>`, or wrap fetches in `Resource`.

9. **Data-dense tables.** Use `Table` (it already has glass header, row hover, horizontal scroll). Numbers in `tabular` cells, right-aligned if comparing. Status cells use `Badge`/`StatusLabel`, not coloured text. Row actions: `Button variant="ghost"` with text, or icon buttons with `aria-label`. Pagination/footers under the table in `text-sm text-muted`.

10. **Faces and people.** Show faces with `FaceThumb`/`Avatar`, never raw `<img className="rounded-md">`. Unrecognised: `Tag tone="warn"` "Unrecognised".

11. **Video.** Use `VideoTile` for every stream. Overlays over video are `.osd-chip` (pills); never plain text on video. Selected video = `.glow`-style inset ring (VideoTile does it with `selected`).

12. **Mobile checklist.** 44px targets (primitives handle it); no horizontal page scroll; toolbars wrap; two-column layouts collapse to one; dialogs are `w-[calc(100%-2rem)]`; nothing relies on hover; content ends above the tab bar (automatic via `main` padding).

13. **Colour discipline.** Replace any ad hoc coloured text with `Tag`/`Dot`. Replace `rounded-md border border-line bg-panel` cards with `Panel` or `.surface rounded-xl`. Replace `border-b` tab strips with `SubNav`. No gradient fills, no `box-shadow` on cards, no emoji.

## Live page (reference implementation)

`pages/Live.tsx` is the model for video-first pages: glass `Toolbar` on top (layout 1/4/9/16, camera picker popover, stream select, PTZ toggle, fullscreen, Activity toggle with unread badge), an edge-to-edge rounded video wall, and the right column holding PTZ (when open) and `ActivityRail`. Single click selects a tile (assign cameras to it from the picker); double-click or the focus button enlarges it with the rest as a filmstrip below (click a filmstrip tile to swap). Under 1024px the rail becomes a bottom sheet toggled by the Activity button and PTZ moves under the wall.

`VideoTile` overlays: top-left state pill, top-right quality/transport pills, bottom-left camera-name pill, controls (focus, playback, remove, fullscreen) fade in bottom-right on hover/focus and always on touch for the selected tile.

## Accessibility

- Visible focus: global 2px accent outline, 2px offset; inputs use border + `ring-4 ring-accent/15`.
- Icon buttons need `aria-label`; popovers set `aria-haspopup` and `aria-expanded`; menus support arrow keys, Esc returns focus to the trigger.
- Contrast: `muted` and `faint` pass AA on canvas, panel and raised. Do not put `faint` on `hover` or glass over bright video.
- Reduced motion: all animation and transition durations collapse to ~0 (see end of `index.css`).
- Status is never colour alone.

## PWA

`public/manifest.webmanifest` theme/background colour is `#07080c`. The PNG app icons in `public/icons/` still use the previous periwinkle mark; regenerate with `apps/web/scripts/generate-icons.mjs` after updating `public/icon.svg` to the ion-cyan mark (`Logo` in `components/icons.tsx`).

## Do and don't

Do: give video the room; pair status colour with glyph and word; use tokens and the surface classes; use primitives before writing markup; keep one primary button per region.

Don't: use the accent for status; stack cards in cards; add shadows or gradients to ordinary cards; hand-roll blur/overlays; add entrance animations; use all caps, em-dash labels or "click here"; put `bg-*` or `shadow-*` utilities on `.surface`/`.glass` elements.
