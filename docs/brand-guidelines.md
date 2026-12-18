# Steward: brand guidelines

## Idea
**The quiet hand.** A good chief of staff is calm, competent and discreet. They notice what matters, prepare it, and get out of the way. Steward should feel like that: precise, unhurried and on your side. It is never loud, never a dashboard full of alarms, and never a guilt machine.

The interface should read as serious professional software (in the family of Linear, Vercel and Stripe): neutral surfaces, exact type, one accent, no decoration without purpose.

## Personality → design decisions
| Trait | Means in the UI |
|---|---|
| Calm | Neutral zinc surfaces, hairline borders, generous but dense-enough spacing, almost no motion |
| Competent | Exact numbers in tabular figures, times in mono, clear hierarchy, tables where data is tabular |
| Warm | Human copy ("Good afternoon", "Nothing needs you right now"), never cute visuals |
| Discreet | Indigo appears only for *now*, active state, focus and primary data; private data stays muted |

## Voice
- Short, direct, kind. "Nothing needs you right now." beats "No items found."
- Absolute dates ("Thu 17 Dec"), concrete next steps, no exclamation marks except real wins.
- Never moralise about rest or leisure.

## Logo
A solid tile (foreground colour) with three agenda bars: the day, in order; the shortest bar is indigo. Used at 28–32px in the sidebar and sign-in; the wordmark is "Steward" in Inter 600. Component: `Monogram` in `apps/web/src/components/ui.tsx`.

## Colour
Built on shadcn/ui CSS variables (`apps/web/src/index.css`), light and dark selected separately:
- **Neutrals (zinc):** `background`, `card`, `muted`, `border`, `foreground`, `muted-foreground`. Panels are white (light) or near-black (dark) on the same background, separated by 1px borders, not shadows.
- **Primary:** near-black in light, near-white in dark (buttons, user messages).
- **Brand accent (indigo):** `brand`, `brand-soft`. Use sparingly: active nav, the "now" line, focus rings, links, the first chart series.
- **Status:** `success`, `warning`, `danger`, `info`, always with a label or icon, as text on a `/10` tint (Badge) or a small dot (StatusDot). Never as big coloured cards.
- **Charts:** the validated dataviz palette (`--series-1…5`, `--series-other` inside `.viz-root`), fixed slot order, never cycled.

Don't use raw Tailwind palette steps or hex values in components; use the semantic classes.

## Typography
- **Inter Variable** for everything (no serif). 14px base; `text-sm` body, `text-xs text-muted-foreground` for meta, `text-xl font-semibold tracking-tight` page titles, `text-sm font-semibold` section titles.
- **Geist Mono** for times, ids, commands and code. Numbers that line up use `.tabular`.

## Shape, depth, motion
- Radius 8px (`rounded-lg`) for panels, 6px (`rounded-md`) for controls and badges. No pills except dots.
- Depth: 1px borders plus at most `shadow-xs`. No gradients, glows or blur except the sticky header.
- Motion: 160ms fade-in on page change; hover states only. Respect reduced motion.

## Components
shadcn/ui primitives live in `apps/web/src/components/ui/` (Radix + Tailwind, added with `npx shadcn@latest add <name>`). App patterns (`PageHeader`, `Card` + `CardTitle`, `Badge`, `StatusDot`, `Stat`, `Empty`, `ErrorNote`) are in `apps/web/src/components/ui.tsx`. The app shell (sidebar, breadcrumbs, ⌘K command menu) is `Layout.tsx`. `Today.tsx` is the reference page.

## Tokens
`apps/web/design-tokens.json` mirrors the CSS variables for tools outside the app.
