/**
 * Learn categories for apps/domains the rules don't know yet. Sends only app names and domains
 * (never titles, URLs or durations-by-time) to Claude Haiku, and stores the answers as "llm" rules,
 * which the user's own corrections always override.
 */
import { CATEGORIES, CATEGORY_IDS, type Category, setCategory, uncategorizedItems } from "@steward/core";
import { z } from "zod";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES } from "./models.ts";

const choices = CATEGORY_IDS.filter((c) => c !== "private") as [Category, ...Category[]];

export async function classifyUnknown(deps: LlmDeps, now = (deps.now ?? (() => new Date()))()): Promise<number> {
  const items = (await uncategorizedItems(deps.db, new Date(now.getTime() - 3 * 86_400_000), 40)).filter(
    (i) => (i.domain || i.app) && i.app !== "redacted",
  );
  if (items.length === 0) return 0;
  const out = await structured(deps, {
    route: ROUTES.classify,
    routeName: "classify",
    system: `Classify each Mac app, iPhone app (bundle id) or website domain into one category for a personal time tracker:
${choices.map((c) => `- ${c}: ${CATEGORIES[c].label}`).join("\n")}
Use "other" when unsure. A web browser itself (Safari, Chrome, Brave, Arc…) with no domain is "other".`,
    user: JSON.stringify(items.map((i, n) => ({ n, app: i.app, domain: i.domain }))),
    schema: z.object({ labels: z.array(z.object({ n: z.number().int(), category: z.enum(choices) })) }),
  });
  let labelled = 0;
  for (const { n, category } of out.labels) {
    const item = items[n];
    if (!item) continue;
    const target = item.domain ? { field: "domain" as const, value: item.domain } : { field: "app" as const, value: item.app! };
    labelled += (await setCategory(deps.db, target, category, "llm")) > 0 ? 1 : 0;
  }
  return labelled;
}
