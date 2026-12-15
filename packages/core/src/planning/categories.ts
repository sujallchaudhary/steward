/**
 * Activity categories and the rules that assign them. Rules are plain regexes over the app name,
 * iOS bundle id, or web domain. Precedence: a domain rule beats an app rule (Brave on github.com is
 * deep work, Brave on youtube.com is not); within a field, the user's corrections > LLM-learned
 * rules > these built-in seeds.
 */
export const CATEGORIES = {
  deep_work: { label: "Deep work", kind: "productive" },
  learning: { label: "Learning", kind: "productive" },
  meetings: { label: "Meetings", kind: "neutral" },
  communication: { label: "Communication", kind: "neutral" },
  admin: { label: "Admin & errands", kind: "neutral" },
  health: { label: "Health & exercise", kind: "productive" },
  entertainment: { label: "Entertainment", kind: "leisure" },
  social_media: { label: "Social media", kind: "leisure" },
  news: { label: "News & browsing", kind: "leisure" },
  other: { label: "Other", kind: "neutral" },
  private: { label: "Private", kind: "neutral" },
} as const;

export type Category = keyof typeof CATEGORIES;
export type CategoryKind = (typeof CATEGORIES)[Category]["kind"];
export const CATEGORY_IDS = Object.keys(CATEGORIES) as Category[];
export const isCategory = (c: string | null | undefined): c is Category => Boolean(c && c in CATEGORIES);
export const categoryKind = (c: string | null | undefined): CategoryKind | null => (isCategory(c) ? CATEGORIES[c].kind : null);

export interface Rule {
  field: "app" | "domain" | "title";
  pattern: string;
  category: string;
  origin: "seed" | "llm" | "user_correction";
}

const seed = (field: Rule["field"], category: Category, pattern: string): Rule => ({ field, pattern, category, origin: "seed" });

export const SEED_RULES: Rule[] = [
  // Deep work
  seed("app", "deep_work", String.raw`^(Code|Visual Studio Code|Cursor|Windsurf|Zed|Xcode|IntelliJ IDEA|PyCharm|WebStorm|GoLand|Android Studio|Sublime Text|Nova|Terminal|iTerm2?|Warp|Ghostty|Alacritty|kitty|Figma|Sketch|Notion|Obsidian|Linear|Pages|Microsoft Word|Microsoft Excel|Numbers|Keynote|Microsoft PowerPoint|Postman|TablePlus|Docker Desktop|Claude)$`),
  seed("domain", "deep_work", String.raw`(^|\.)(github\.com|gitlab\.com|bitbucket\.org|stackoverflow\.com|stackexchange\.com|vercel\.com|netlify\.com|linear\.app|figma\.com|notion\.so|claude\.ai|chatgpt\.com|console\.cloud\.google\.com|aws\.amazon\.com|localhost|docs\.google\.com|sheets\.google\.com|slides\.google\.com|npmjs\.com|developer\.mozilla\.org)$`),
  seed("domain", "deep_work", String.raw`^docs\.`),
  // Learning
  seed("app", "learning", String.raw`^(Kindle|Books|Anki|Duolingo|com\.duolingo\.DuolingoMobile|com\.amazon\.Lassen|com\.apple\.iBooks|net\.ankiweb\.droid)$`),
  seed("domain", "learning", String.raw`(^|\.)(coursera\.org|udemy\.com|edx\.org|khanacademy\.org|arxiv\.org|wikipedia\.org|roadmap\.sh|exercism\.org|leetcode\.com|brilliant\.org|freecodecamp\.org|readwise\.io|substack\.com|medium\.com|dev\.to|frontendmasters\.com|egghead\.io|scholar\.google\.com)$`),
  // Meetings
  seed("app", "meetings", String.raw`^(zoom\.us|Zoom|Microsoft Teams|FaceTime|Webex|Around|us\.zoom\.videomeetings|com\.microsoft\.skype\.teams)$`),
  seed("domain", "meetings", String.raw`(^|\.)(meet\.google\.com|zoom\.us|teams\.microsoft\.com|whereby\.com)$`),
  // Communication
  seed("app", "communication", String.raw`^(Slack|Discord|Mail|Microsoft Outlook|Spark|Superhuman|Messages|WhatsApp|Telegram|Signal|net\.whatsapp\.WhatsApp|com\.apple\.MobileSMS|com\.apple\.mobilemail|ph\.telegra\.Telegraph|org\.whispersystems\.signal|com\.tinyspeck\.chatlyio|com\.hammerandchisel\.discord|com\.google\.Gmail)$`),
  seed("domain", "communication", String.raw`(^|\.)(mail\.google\.com|outlook\.(live|office)\.com|app\.slack\.com|web\.whatsapp\.com|web\.telegram\.org|discord\.com|mail\.proton\.me)$`),
  // Admin
  seed("app", "admin", String.raw`^(Calendar|Finder|System Settings|System Preferences|1Password.*|Bitwarden|Preview|Reminders|Notes|Shortcuts|App Store|com\.apple\.mobilecal|com\.apple\.reminders|com\.apple\.Preferences|com\.google\.calendar)$`),
  seed("domain", "admin", String.raw`(^|\.)(calendar\.google\.com|drive\.google\.com|amazon\.[a-z.]+|flipkart\.com|paypal\.com|stripe\.com)$`),
  // Health
  seed("app", "health", String.raw`^(com\.apple\.Health|com\.strava\.stravaride|com\.nike\.nikeplus-gps|com\.apple\.Fitness|Strava|Health|Fitness)$`),
  seed("domain", "health", String.raw`(^|\.)(strava\.com)$`),
  // Entertainment
  seed("app", "entertainment", String.raw`^(Netflix|TV|Prime Video|Hotstar|YouTube|IINA|VLC|Steam|com\.google\.ios\.youtube|com\.netflix\.Netflix|in\.startv\.hotstar|com\.amazon\.aiv\.AIVApp|com\.apple\.tv|tv\.twitch)$`),
  seed("domain", "entertainment", String.raw`(^|\.)(youtube\.com|youtu\.be|netflix\.com|primevideo\.com|hotstar\.com|twitch\.tv|disneyplus\.com|hulu\.com|9gag\.com)$`),
  // Social media
  seed("app", "social_media", String.raw`^(Instagram|Facebook|X|Twitter|Reddit|TikTok|Threads|Snapchat|LinkedIn|Pinterest|com\.burbn\.instagram|com\.facebook\.Facebook|com\.atebits\.Tweetie2|com\.zhiliaoapp\.musically|com\.reddit\.Reddit|com\.linkedin\.LinkedIn|com\.burbn\.barcelona|com\.toyopagroup\.picaboo|pinterest)$`),
  seed("domain", "social_media", String.raw`(^|\.)(instagram\.com|facebook\.com|x\.com|twitter\.com|reddit\.com|tiktok\.com|threads\.net|linkedin\.com|pinterest\.com|bsky\.app|snapchat\.com)$`),
  // News
  seed("domain", "news", String.raw`(^|\.)(news\.ycombinator\.com|nytimes\.com|bbc\.(com|co\.uk)|theguardian\.com|cnn\.com|news\.google\.com|inshorts\.com|thehindu\.com|indiatimes\.com|ndtv\.com|theverge\.com|techcrunch\.com)$`),
  seed("app", "news", String.raw`^(News|com\.apple\.news|com\.google\.GoogleMobile)$`),
];

const ORIGIN_RANK: Record<Rule["origin"], number> = { user_correction: 0, llm: 1, seed: 2 };
const fieldRank = (f: Rule["field"]) => (f === "domain" ? 0 : f === "app" ? 1 : 2);

/** Compile once; invalid user/LLM regexes are skipped rather than crashing ingestion. */
export function compileRules(rules: Rule[]) {
  return rules
    .map((r) => {
      try {
        return { ...r, re: new RegExp(r.pattern, "i") };
      } catch {
        return null;
      }
    })
    .filter((r): r is Rule & { re: RegExp } => r !== null)
    // Domain rules first (any origin), then app rules; within each, user > llm > seed. So correcting
    // "Brave Browser" never re-labels known sites browsed in it.
    .sort((a, b) => fieldRank(a.field) - fieldRank(b.field) || ORIGIN_RANK[a.origin] - ORIGIN_RANK[b.origin]);
}

export type CompiledRules = ReturnType<typeof compileRules>;

export function categorize(rules: CompiledRules, item: { app?: string | null; domain?: string | null }): string | null {
  if (item.app === "redacted" || item.domain === "redacted") return "private";
  for (const r of rules) {
    const value = r.field === "domain" ? item.domain : r.field === "app" ? item.app : null;
    if (value && r.re.test(value)) return r.category;
  }
  return null;
}

/** An exact-match rule for a single app or domain (used for user corrections and LLM labels). */
export const exactPattern = (value: string) => `^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
