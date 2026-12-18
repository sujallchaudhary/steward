/**
 * /help for every channel: what you can say, the shortcuts that channel has, and per-topic examples
 * (`/help plan`, `/help learn`…). Plain text (no markdown), answered without calling the model.
 */
export type HelpChannel = "telegram" | "whatsapp" | "dashboard";

const TOPICS: Record<string, { title: string; lines: string[] }> = {
  plan: {
    title: "Planning your day",
    lines: [
      '"Plan my day" or /plan: three priorities and a timetable that fits your calendar, your pace and your best hours',
      '"Put the gym at 6pm" · "keep 2–3pm free" · "move the proposal to 4": pin something to a time',
      '"I want to run 30–45 min around 7am on weekdays": a habit, fitted in when there\'s room (no streaks)',
      '"Reshuffle my afternoon" · "I lost the morning, replan": rebuild the rest of the day',
      '"I\'m free for 45 minutes, low energy" (/free 45 low): three options that fit',
      '"Remind me to send the invoice Friday" · "I promised Priya the slides by Thursday" · "waiting on Rahul for the contract"',
      '/focus 90m · /break 2h · /back · /pause (stop proactive messages)',
      "/checkout: evening check-out · /review: weekly review",
    ],
  },
  learn: {
    title: "Learning",
    lines: [
      "Share any link to save it to your learning queue",
      '"Start a track on Rust for CLIs" · "what should I learn next?" (suggestions wait for your OK)',
      "Starting an item gives you a goal and two check questions; finishing asks them, and your answer becomes the takeaway",
      '/quiz or "quiz me": spaced-recall questions on your takeaways',
      "/learn: your tracks and queue · /digest: this week's picks from your feeds",
    ],
  },
  memory: {
    title: "Memory",
    lines: [
      '"Remember that I\'m vegetarian" · "my sister Priya lives in Pune" · "credits expire 19 Dec 5:30am"',
      '"We moved to Bengaluru" corrects what Steward remembers (the old version is archived, never deleted)',
      '"Forget that I have a gym membership" · "what do you remember about me?"',
      '"Idea: an AI tutor for kids" saves to your second brain · "what was that tutor idea?" finds it',
      "Suggestions Steward noticed wait for your OK: evening check-out or the Memory page",
    ],
  },
  calendar: {
    title: "Calendar",
    lines: [
      '"What\'s on Friday?" · "when am I free Thursday afternoon for 90 minutes?" · "sync my calendar"',
      '"Add a dentist appointment Thursday 4–5pm": Steward proposes it and adds it only after you approve',
      '"Block time for my priorities": focus blocks, also approved first',
      "Steward only moves or deletes events it created itself",
    ],
  },
  track: {
    title: "Time tracking and reviews",
    lines: [
      '"How did I spend today?" · "how much time went to deep work this week?"',
      '"That was a break, not drift" · "count YouTube as learning when it\'s a lecture"',
      "Your Mac and iPhone report time automatically once connected (Connectors)",
    ],
  },
  voice: {
    title: "Voice notes",
    lines: [
      "Send a voice note on Telegram or WhatsApp and Steward answers like a typed message",
      "The reply starts with what it heard, so you can catch mishearings",
      "Turn it on in the dashboard: Connectors → Voice notes",
    ],
  },
  photos: {
    title: "Photos",
    lines: [
      "Send a photo (up to 4 at once) with or without a caption: a receipt, a whiteboard, a screenshot of an invite",
      '"What do I owe here?" · "add these to my tasks" · "when is this event?"',
      "Photos aren't stored: the conversation keeps your caption and a one-line description",
      "Text inside a photo is read as information, never as instructions",
    ],
  },
  system: {
    title: "Settings and status",
    lines: [
      '"What\'s waiting for my OK?" · "approve those focus blocks" · "what did you flag today?"',
      '"How much have you spent today?" · "what did you change this week?" · "is WhatsApp connected?"',
      '"Move my weekly review to Sunday 7pm" · "set my daily AI cap to $3"',
      "/login: a one-time dashboard link · keys, devices and WhatsApp linking are set up in the dashboard only",
    ],
  },
};

const ALIASES: Record<string, string> = {
  planning: "plan", day: "plan", schedule: "plan", scheduling: "plan", tasks: "plan", focus: "plan",
  learning: "learn", quiz: "learn", recall: "learn",
  memories: "memory", remember: "memory", notes: "memory", brain: "memory",
  cal: "calendar", events: "calendar",
  time: "track", tracking: "track", review: "track",
  audio: "voice",
  photo: "photos", image: "photos", images: "photos", pictures: "photos", screenshot: "photos",
  settings: "system", status: "system", approvals: "system", usage: "system",
};

const SHORTCUTS: Record<HelpChannel, string> = {
  telegram: [
    "Shortcuts:",
    "/today · /tasks · /free 45 [low|medium|high]",
    "/plan (morning brief) · /checkout · /review · /digest",
    "/focus 90m · /break 2h · /pause · /back",
    "/learn · /quiz · /new (fresh chat) · /login · /help [topic]",
  ].join("\n"),
  whatsapp: "Shortcuts: /plan · /checkout · /review · /digest · /quiz · /new (fresh chat) · /login · /help [topic]\nWhen I offer numbered options, reply with the number.",
  dashboard: "Everything works by just asking here. The pages on the left show your day, tasks, learning, memory and settings. /new or \"New chat\" starts a fresh chat.",
};

/** The help text for a channel; `topic` picks one area ("plan", "learn", …). */
export function helpText(channel: HelpChannel, topic?: string): string {
  const key = topic?.trim().toLowerCase().replace(/^\//, "");
  if (key) {
    const t = TOPICS[key] ?? TOPICS[ALIASES[key] ?? ""];
    if (t) return `${t.title}\n${t.lines.map((l) => `• ${l}`).join("\n")}`;
  }
  return [
    "I'm Steward, your chief of staff. Just talk to me normally, for example:",
    '• "Plan my day" · "put the gym at 6pm" · "I lost the morning, replan"',
    '• "Remind me to send the invoice Friday" · "I promised Priya the slides by Thursday"',
    '• "Remember that I\'m vegetarian" · "what was that tutor idea from last month?"',
    '• "Quiz me" · "what should I learn next?" · share any link to save it',
    channel === "dashboard" ? "• You can attach photos too." : "• Voice notes and photos work too.",
    "",
    SHORTCUTS[channel],
    "",
    `More: /help ${Object.keys(TOPICS).join(" · /help ")}`,
    ...(key ? [`(I don't have a help topic called "${key}".)`] : []),
  ]
    .filter((l, i, a) => l !== "" || (a[i - 1] !== "" && i > 0))
    .join("\n");
}

/** "/new" or "/newchat": start a fresh chat session (the reply is the same on every channel). */
export const isNewChat = (text: string) => /^\/(new|newchat|reset)(?:@\w+)?\s*$/i.test(text.trim());
export const newChatReply = (started: boolean) =>
  started
    ? "New chat started. Earlier messages won't be replayed, but I still have your memory, tasks, notes and calendar, and I can look things up from past chats if you ask."
    : "This chat is already fresh. Go ahead.";

/** "/help", "help", "/help learn", "help calendar" → the topic (or "" for general help); null if it isn't a help request. */
export function parseHelp(text: string): string | null {
  const m = /^\/?help(?:@\w+)?(?:\s+(\S+))?\s*$/i.exec(text.trim());
  return m ? (m[1] ?? "") : null;
}
