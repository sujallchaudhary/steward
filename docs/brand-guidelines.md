# Steward: brand guidelines

## Idea
**The quiet hand.** A good chief of staff is calm, competent, warm and discreet. They notice what matters, prepare it, and get out of the way. Steward should feel like that: unhurried, precise and on your side. It is never loud, never a dashboard full of alarms, and never a guilt machine.

## Personality → design decisions
| Trait | Means in the UI |
|---|---|
| Calm | Warm paper surfaces, generous space, one accent colour, subtle motion |
| Competent | Exact numbers, tabular figures, clear hierarchy, no decoration without purpose |
| Warm | A soft serif for titles and the daily briefing; human copy ("Good afternoon") |
| Discreet | Brass appears only for *now*, focus and things that need you; private data stays muted |

## Voice
- Short, direct, kind. "Nothing needs you right now." beats "No items found."
- Absolute dates ("Thu 17 Dec"), concrete next steps, no exclamation marks except real wins.
- Never moralise about rest or leisure.

## Logo
A monogram: a brass **S** traced as a ribbon with a key bow (the steward's key), on a deep ink tile. It's used at 28px in the app and as the favicon. The wordmark is "Steward" in Fraunces 600. Keep clear space equal to the bow's diameter.

## Colour
| Role | Light | Dark | Use |
|---|---|---|---|
| Paper (page) | `#FAF8F4` | `#101216` | App background |
| Surface (card) | `#FFFFFF` | `#171A20` | Cards, panels |
| Hairline | `#E6E1D7` | `rgba(255,255,255,.07)` | Borders, dividers |
| Ink (text) | `#1E2129` | `#ECEAE4` | Primary text |
| Muted text | `#5C5B58` | `#A7A399` | Secondary text |
| **Ink navy** | `#1E2A44` | `#ECEAE4` (inverted) | Primary buttons, active states |
| **Brass** | `#C08A2B` | `#D09E45` | *Now*, focus, attention, the logo |
| Sage | `#3F7559` | `#6FA88A` | Done, healthy, good |
| Amber/brass soft | `#F5EAD3` | `#45311A` | Highlights, "needs your OK" |
| Clay | `#9C4336` | `#D06F5C` | Errors, overdue, failed |
| Slate blue | `#3B5D86` | `#6690BD` | Info, calendar |

Neutrals are a warm-to-ink ramp (`stone-*` in Tailwind is redefined to it). Status colours always come with an icon or label, never colour alone.

**Data visualisation** keeps the validated categorical slots from the dataviz system (`--series-1…5`): productive = slot 1, leisure = slot 2, neutral = slot 3. Text never takes a series colour.

## Typography
- **Fraunces Variable** (display): page titles, the daily greeting, hero numbers. Weight 500–600, optical size auto, tracking -0.01em.
- **Inter Variable** (UI): everything else. 14px base, 13px secondary, 11px labels (uppercase, +0.06em tracking).
- Numbers: `tabular-nums` wherever values line up.
- Both fonts are self-hosted (@fontsource), so the dashboard makes no third-party font requests.

## Shape, depth, motion
- Radius: 10px controls, 14px inner panels, 18px cards, full for badges and pills.
- Depth: hairline borders plus one very soft shadow in light mode; borders only in dark mode.
- Motion: 160–220ms, ease-out. Pages fade up 4px on enter. Nothing loops except the live indicator. Everything respects `prefers-reduced-motion`.

## Tokens
The machine-readable source is `apps/web/design-tokens.json`, implemented as CSS variables and Tailwind theme values in `apps/web/src/index.css`.
