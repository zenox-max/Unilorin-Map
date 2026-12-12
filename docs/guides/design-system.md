# Design system & motion

The visual system lives in `src/style.css` as CSS custom-property tokens
(see the `:root` block at the top of the file). This page is the human
reference for those tokens and the rules they encode; when they disagree,
the stylesheet wins and this page should be updated.

## Colour

Dark-first identity: deep charcoal/black surfaces (`--bg-canvas`,
`--surface`, `--surface-solid`, `--surface-elevated`, `--surface-hover`),
neutral ink text (`--ink`, `--ink-secondary`, `--muted`), hairline borders
(`--border`, `--border-strong`, `--border-focus`), and restrained accents —
crimson `--accent` (#c8102e) for primary actions/active states, blue
`--accent-blue` and cyan `--accent-cyan` as secondary highlights, emerald
`--accent-emerald` for success/verified, amber `--accent-amber` for
warnings. Soft variants (`--accent-soft`, `--accent-blue-soft`, …) are the
tinted-background forms of each accent. A light theme
(`body.theme-light`) redefines the same tokens; components must use tokens,
never literal colours, so both themes hold. The accent colour is also
user-configurable (Settings → Personalization sets `--accent` at runtime).

Gradients are not a design device here: they appear only where they carry
meaning (hero image scrims, the place-header art fallback).

## Typography

One family, **Inter** (400–800, loaded from Google Fonts with system
fallbacks). Scale tokens:

| Token | Size | Used for |
|---|---|---|
| `--text-xl` | 1.375rem | Place titles, panel headings |
| `--text-lg` | 1.0625rem | Prominent secondary headings |
| `--text-base` | 0.9375rem | Body copy, section titles |
| `--text-sm` | 0.8125rem | Secondary text, nav labels, controls |
| `--text-xs` | 0.6875rem | Metadata, chips, tab labels, captions |

Weights: 400 body, 500–600 emphasis/labels, 700–800 headings/active states.
Numeric readouts (status bar, meta values, route times) use
`font-variant-numeric: tabular-nums` so digits don't jitter.

## Spacing, radius, elevation

- Spacing is a 4px grid: `--space-1` (4) … `--space-8` (32). Panels pad with
  `--space-4`/`--space-5`; rows stack with `--space-2`/`--space-3`.
- Radius: `--radius-sm` 8 (inputs/chips) → `--radius-md` 12 (cards) →
  `--radius-lg` 16 → `--radius-xl` 20 (floating panels) → `--radius-pill`.
- Elevation: `--shadow-sm/md/lg` matched to surface level; floating panels
  use `--shadow-lg` with `--border-strong`.
- Layout anchors: `--sidebar-w`, `--shell-l`, `--panel-w` (364px),
  `--status-h`. Place panels keep the map visible: fixed right, width
  `min(--panel-w, 100vw - 32px)`, tab bar sized to fit without scrolling.

## Surfaces & states

Every panel (search, place details, directions, Studio, settings,
community overlays) shares: `--surface-solid` background, 1px
`--border-strong`, `--radius-xl`, `--shadow-lg`, sticky header with the
same close/back affordances, and `--space-4` body padding. Community and
loading surfaces additionally implement loading/empty/error states with
the same dashed-border empty treatment — replicate that pattern rather
than inventing per-screen variants.

Focus is always visible: buttons/links/tabs/checkbox/range/select get a
2px `--border-focus` outline on `:focus-visible`; text inputs keep their
border-colour focus treatment (a square outline around pill inputs looks
broken — see the audit note in the roadmap).

## Motion

Two easings only, both tokenised:

| Token | Value | Use |
|---|---|---|
| `--ease-standard` | 0.16s `cubic-bezier(0.2, 0, 0, 1)` | Hovers, control state changes |
| `--ease-smooth` | 0.28s `cubic-bezier(0.32, 0.72, 0, 1)` | Panel enter/exit (`slide-up`), larger transitions |
| `--ease-slow` | 0.5s `ease` | Splash fade-out, navigation progress fill |

Loop animations (spinner, shimmer skeleton, splash progress bar, compass
needle at 0.1s linear) keep content-specific durations — they are
functional loops/readouts, not transitions, and are the documented
exception to tokenised durations.

Camera motion is MapLibre's own easing (`flyTo`/`fitBounds`/`easeTo`
durations are chosen per transition: ~0.5 s for small adjustments, ~0.9 s
for place selection, multi-second for the optional globe-to-campus tour).
Rules:

- Animate state changes, not decoration; nothing animates continuously
  except loading spinners and the compass needle readout.
- `prefers-reduced-motion` disables stylesheet animation globally and
  shortens JS camera tours to a single short transition.
- User input always wins over animation: map tours cancel on
  pointer/wheel interaction.

## Responsive behaviour

Below 860px the sidebar collapses to a bottom mobile nav, panels become
bottom sheets capped at ~58vh, the place hero compacts (104px, smaller
initials tile), and the wizard becomes a bottom sheet. Touch targets stay
≥40px for map tools; tab bars fit their panel without horizontal
scrolling (verified by measurement at 1440px and 390px).
