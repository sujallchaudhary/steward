/**
 * WhatsApp channel (unofficial): Steward runs as a linked device on a spare number via Baileys
 * (WhatsApp Web's protocol). The owner messages that number from their primary number; anyone
 * else is ignored. WhatsApp's terms don't allow unofficial clients, so the spare number may be banned.
 *
 * Design after nod's "linked" mode: an encrypted session in Postgres, a single allowed number
 * (LIDs resolved back to phone numbers), groups/status/newsletters dropped, backoff reconnects,
 * and a time-boxed linking window. Buttons become "reply 1, 2 or 3".
 */
import { type Button, type ChatImage, ImageError, MAX_IMAGE_BYTES, toChatImage } from "@steward/brain";
import { type DB, startChatSession } from "@steward/core";
import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  type WAMessage,
  type WASocket,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  jidDecode,
  makeCacheableSignalKeyStore,
  makeWASocket,
} from "baileys";
import type { Logger } from "pino";
import QRCode from "qrcode";
import { chunkText, whileTyping } from "./bot.ts";
import { helpText, isNewChat, newChatReply } from "./help.ts";
import { type ButtonDeps, handleButton, startQuiz } from "./buttons.ts";
import type { RuntimeConfig } from "./config.ts";
import { clearPgAuthState, usePgAuthState } from "./integrations/whatsapp-auth.ts";
import { VoiceError, heardLine, voiceText } from "./integrations/voice.ts";

export interface WhatsAppStatus {
  state: "off" | "unlinked" | "linking" | "connecting" | "open" | "error";
  /** PNG data URL of the current linking QR code. */
  qr?: string;
  pairingCode?: string;
  /** The spare number Steward is linked to. */
  linkedNumber?: string;
  error?: string;
  ownerNumber?: string;
}

export interface WhatsAppDeps {
  db: DB;
  secret: string;
  config: RuntimeConfig;
  log: Logger;
  /** The agent. Returns the reply text. `images`: photos for this turn (caption = text). */
  onText: (text: string, meta?: { images?: ChatImage[] }) => Promise<string>;
  loginLink: () => Promise<string>;
  ritual?: (kind: "morning" | "evening" | "weekly" | "digest") => Promise<string>;
  buttons: ButtonDeps;
  onChange?: () => void;
  /** Voice notes: audio → transcript (throws VoiceError with a user-facing message). Absent = off. */
  transcribe?: (audio: Uint8Array, seconds: number) => Promise<string>;
  /** For tests: download a message's media. */
  downloadAudio?: (m: WAMessage) => Promise<Uint8Array>;
  /** For tests: download a photo message's image. */
  downloadImage?: (m: WAMessage) => Promise<Uint8Array>;
}

const LINK_WINDOW = 5 * 60_000;
const OPTIONS_TTL = 24 * 60 * 60_000;
const digits = (v: string | undefined) => (v ?? "").replace(/\D/g, "");
const mask = (n: string) => (n.length > 4 ? `…${n.slice(-4)}` : "…");



export class WhatsAppRuntime {
  private sock?: WASocket;
  private state: WhatsAppStatus["state"] = "off";
  private qr?: string;
  private pairingCode?: string;
  private pairingPhone?: string;
  private error?: string;
  private linkingUntil = 0;
  private registered = false;
  private retries = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** The owner's chat as WhatsApp addressed it (phone JID or LID); replies go there. */
  private ownerJid?: string;
  /**
   * Numbered options offered recently, answered by number. Messages sent close together
   * (e.g. three memory questions) continue the numbering. Each option works once.
   */
  private options?: { buttons: Array<Button & { used?: boolean }>; at: number };
  /** One owner message at a time, in order. */
  private queue: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(private deps: WhatsAppDeps) {}

  private get settings() {
    return this.deps.config.get("whatsapp");
  }

  isOpen(): boolean {
    return this.state === "open" && Boolean(this.sock);
  }

  /** Follow the settings: connect when on and linked, stop when off. Never throws. */
  async apply(): Promise<void> {
    try {
      if (this.settings.enabled !== "on") {
        await this.stop();
        this.state = "off";
        return;
      }
      if (this.sock) return;
      const { state } = await usePgAuthState(this.deps.db, this.deps.secret);
      this.registered = Boolean(state.creds.registered || state.creds.me);
      if (this.registered) await this.connect();
      else this.state = "unlinked";
    } catch (err) {
      this.fail(err);
    }
  }

  /** Start a 5-minute linking window: a QR code, or a pairing code if a phone number is given. */
  async startLinking(phone?: string): Promise<void> {
    if (this.settings.enabled !== "on") throw new Error("Turn WhatsApp on and save first");
    await this.stop();
    await clearPgAuthState(this.deps.db); // a fresh device identity for each link attempt
    this.registered = false;
    this.linkingUntil = Date.now() + LINK_WINDOW;
    this.pairingPhone = digits(phone) || undefined;
    this.pairingCode = undefined;
    this.qr = undefined;
    this.error = undefined;
    this.state = "linking";
    await this.connect();
  }

  async unlink(): Promise<void> {
    const sock = this.sock;
    await this.stop();
    if (sock) await sock.logout().catch(() => {});
    await clearPgAuthState(this.deps.db);
    this.registered = false;
    this.state = this.settings.enabled === "on" ? "unlinked" : "off";
    this.deps.log.info("whatsapp unlinked");
  }

  async stop(): Promise<void> {
    this.generation++;
    clearTimeout(this.retryTimer);
    const sock = this.sock;
    this.sock = undefined;
    if (sock) {
      sock.ev.removeAllListeners("connection.update");
      sock.ev.removeAllListeners("messages.upsert");
      sock.ev.removeAllListeners("creds.update");
      await sock.end(undefined).catch(() => {});
    }
  }

  status(): WhatsAppStatus {
    const me = this.sock?.user?.id;
    return {
      state: this.state,
      qr: this.state === "linking" ? this.qr : undefined,
      pairingCode: this.state === "linking" ? this.pairingCode : undefined,
      linkedNumber: me ? jidDecode(me)?.user : undefined,
      error: this.error,
      ownerNumber: digits(this.settings.ownerNumber) || undefined,
    };
  }

  private fail(err: unknown) {
    this.state = "error";
    this.error = err instanceof Error ? err.message.slice(0, 200) : String(err);
    this.deps.log.error({ err: this.error }, "whatsapp problem");
  }

  private async connect(): Promise<void> {
    await this.stop();
    const gen = ++this.generation;
    const { state, saveCreds } = await usePgAuthState(this.deps.db, this.deps.secret);
    const waLog = this.deps.log.child({ module: "whatsapp" }, { level: "warn" });
    const sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, waLog) },
      logger: waLog,
      browser: Browsers.appropriate("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      shouldIgnoreJid: (jid) => Boolean(isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)),
    });
    this.sock = sock;
    if (this.state !== "linking") this.state = "connecting";

    sock.ev.on("creds.update", () => void saveCreds().catch((err) => this.deps.log.error({ err: String(err) }, "whatsapp: saving session failed")));

    sock.ev.on("connection.update", async (u) => {
      if (gen !== this.generation) return;
      if (u.qr && this.state === "linking") {
        if (this.pairingPhone && !this.pairingCode) {
          this.pairingCode = await sock.requestPairingCode(this.pairingPhone).catch((err) => {
            this.error = `Couldn't get a pairing code: ${String(err).slice(0, 120)}`;
            return undefined;
          });
        } else if (!this.pairingPhone) {
          this.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 280 });
        }
        this.deps.onChange?.();
      }
      if (u.connection === "open") {
        this.state = "open";
        this.registered = true;
        this.retries = 0;
        this.qr = undefined;
        this.pairingCode = undefined;
        this.error = undefined;
        this.deps.log.info({ number: mask(jidDecode(sock.user?.id)?.user ?? "") }, "whatsapp connected");
        this.deps.onChange?.();
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        await this.onClose(gen, code);
        this.deps.onChange?.();
      }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (gen !== this.generation || type !== "notify") return;
      for (const m of messages) {
        this.queue = this.queue.then(() => this.handle(sock, m)).catch((err) => this.deps.log.error({ err: String(err) }, "whatsapp message failed"));
      }
    });
  }

  private async onClose(gen: number, code: number | undefined) {
    if (gen !== this.generation) return;
    this.sock = undefined;
    if (code === DisconnectReason.loggedOut) {
      await clearPgAuthState(this.deps.db);
      this.registered = false;
      this.state = "unlinked";
      this.error = "WhatsApp removed Steward's linked device. Link again to continue.";
      this.deps.log.warn("whatsapp logged out");
      return;
    }
    if (code === DisconnectReason.connectionReplaced) {
      this.state = "error";
      this.error = "Another session took over Steward's WhatsApp connection. Unlink and link again if this keeps happening.";
      return;
    }
    if (code === DisconnectReason.forbidden) {
      this.state = "error";
      this.error = "WhatsApp refused the connection (403). The number may be restricted.";
      return;
    }
    if (!this.registered && code !== DisconnectReason.restartRequired && Date.now() > this.linkingUntil) {
      this.state = "unlinked";
      this.error = "Linking timed out. Press Link to try again.";
      return;
    }
    // Normal after pairing (restartRequired), or a dropped connection: reconnect with backoff.
    const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(60_000, 1_000 * 2 ** this.retries++);
    if (this.state !== "linking") this.state = "connecting";
    this.retryTimer = setTimeout(() => {
      if (gen === this.generation) void this.connect().catch((err) => this.fail(err));
    }, delay);
  }

  /** The owner's phone number behind a message (WhatsApp may address chats by LID). */
  private async senderNumber(sock: WASocket, m: WAMessage): Promise<string | undefined> {
    const jid = m.key.remoteJid ?? undefined;
    if (!jid) return undefined;
    if (!isLidUser(jid)) return jidDecode(jid)?.user;
    const pn = m.key.remoteJidAlt ?? (await sock.signalRepository.lidMapping.getPNForLID(jid).catch(() => null)) ?? undefined;
    return pn ? jidDecode(pn)?.user : undefined;
  }

  private async handle(sock: WASocket, m: WAMessage): Promise<void> {
    const jid = m.key.remoteJid;
    if (!jid || m.key.fromMe || !m.message) return;
    if (isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)) return;
    const from = await this.senderNumber(sock, m);
    const owner = digits(this.settings.ownerNumber);
    if (!owner || from !== owner) {
      this.deps.log.warn({ from: from ? mask(from) : "unknown" }, "ignored whatsapp message from an unknown number");
      return;
    }
    this.ownerJid = jid;
    const msg = m.message;
    if (msg.audioMessage) {
      await sock.readMessages([m.key]).catch(() => {});
      if (!this.deps.transcribe) return this.say("Voice notes are off. Turn them on in the dashboard: Connectors → Voice notes.");
      if (this.ownerJid) await sock.sendPresenceUpdate("composing", this.ownerJid).catch(() => {});
      try {
        const audio = this.deps.downloadAudio ? await this.deps.downloadAudio(m) : new Uint8Array(await downloadMediaMessage(m, "buffer", {}));
        const transcript = await this.deps.transcribe(audio, Number(msg.audioMessage.seconds ?? 0));
        this.options = undefined;
        await this.agent(sock, voiceText(transcript), heardLine(transcript));
      } catch (err) {
        await this.say(err instanceof VoiceError ? err.message : "I couldn't get that voice note. Could you send it again, or type it?");
      }
      this.deps.onChange?.();
      return;
    }
    if (msg.imageMessage) {
      // Photos: never stored; the agent gets the image for this turn, the caption is the user's text.
      await sock.readMessages([m.key]).catch(() => {});
      this.options = undefined;
      if (this.ownerJid) await sock.sendPresenceUpdate("composing", this.ownerJid).catch(() => {});
      try {
        if (Number(msg.imageMessage.fileLength ?? 0) > MAX_IMAGE_BYTES) {
          throw new ImageError(`That image is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Could you send a smaller or compressed one?`);
        }
        const bytes = this.deps.downloadImage ? await this.deps.downloadImage(m) : new Uint8Array(await downloadMediaMessage(m, "buffer", {}));
        const image = toChatImage(bytes);
        await this.agent(sock, (msg.imageMessage.caption ?? "").trim(), undefined, [image]);
      } catch (err) {
        await this.say(err instanceof ImageError ? err.message : "I couldn't get that image. Could you send it again?");
      }
      this.deps.onChange?.();
      return;
    }
    const text = (msg.conversation ?? msg.extendedTextMessage?.text ?? msg.videoMessage?.caption ?? "").trim();
    await sock.readMessages([m.key]).catch(() => {});
    if (!text) {
      await this.say("I can read text messages, voice notes and photos for now.");
      return;
    }
    await this.route(sock, text);
    this.deps.onChange?.();
  }

  private async route(sock: WASocket, text: string): Promise<void> {
    const pick = /^\s*(\d{1,2})\s*\.?\s*$/.exec(text);
    const offered = this.options && Date.now() - this.options.at < OPTIONS_TTL ? this.options : undefined;
    if (!pick || !offered) this.options = undefined; // any other message ends the menu
    if (pick && offered) {
      const b = offered.buttons[Number(pick[1]) - 1];
      if (b?.used) return this.say("Already done.");
      if (b) {
        b.used = true;
        const r = await handleButton(this.deps.buttons, b.data, new Date());
        if (r.toast) await this.say(r.toast);
        for (const reply of r.replies) await this.send(reply.text, reply.buttons);
        if (r.follow) await this.agent(sock, r.follow);
        return;
      }
    }
    const cmd = text.toLowerCase().split(/\s+/)[0];
    if (cmd === "/help" || cmd === "/start") return this.say(helpText("whatsapp", cmd === "/help" ? text.trim().split(/\s+/)[1] : undefined));
    if (isNewChat(cmd ?? "")) return this.say(newChatReply((await startChatSession(this.deps.db, new Date(), "whatsapp")).started));
    if (cmd === "/login") return this.say(`Dashboard (one-time link, 10 minutes):\n${await this.deps.loginLink()}`);
    if (cmd === "/quiz") {
      for (const reply of (await startQuiz(this.deps.buttons.db, new Date())).replies) await this.send(reply.text, reply.buttons);
      return;
    }
    const rituals = { "/plan": "morning", "/checkout": "evening", "/review": "weekly", "/digest": "digest" } as const;
    if (cmd && cmd in rituals && this.deps.ritual) {
      const r = await this.deps.ritual(rituals[cmd as keyof typeof rituals]);
      if (r !== "sent" && !r.startsWith("sent")) await this.say(`(${r})`);
      return;
    }
    await this.agent(sock, text);
  }

  private async agent(sock: WASocket, text: string, prefix?: string, images?: ChatImage[]) {
    // WhatsApp drops "typing…" after a few seconds: keep re-sending it until the reply is ready.
    const jid = this.ownerJid;
    const reply = await whileTyping(
      async () => (jid ? sock.sendPresenceUpdate("composing", jid) : undefined),
      () => (images?.length ? this.deps.onText(text, { images }) : this.deps.onText(text)),
    );
    if (jid) await sock.sendPresenceUpdate("paused", jid).catch(() => {});
    await this.say(prefix ? `${prefix}\n\n${reply}` : reply);
  }

  private async say(text: string) {
    await this.send(text);
  }

  /**
   * Send to the owner. Buttons become numbered options ("reply 1, 2 or 3").
   * Returns false when WhatsApp isn't connected or no owner number is set.
   */
  async send(text: string, buttons?: Button[][]): Promise<boolean> {
    const sock = this.sock;
    const owner = digits(this.settings.ownerNumber);
    if (!sock || this.state !== "open" || !owner) return false;
    const to = this.ownerJid ?? `${owner}@s.whatsapp.net`;
    const flat = buttons?.flat() ?? [];
    // Continue the numbering if the previous menu went out moments ago and is still open.
    const keep = this.options && Date.now() - this.options.at < 10 * 60_000 ? this.options.buttons : [];
    const start = keep.length;
    const body = flat.length ? `${text}\n\n${flat.map((b, i) => `${start + i + 1}. ${b.text}`).join("\n")}\nReply with a number.` : text;
    for (const chunk of chunkText(body)) await sock.sendMessage(to, { text: chunk });
    if (flat.length) this.options = { buttons: [...keep, ...flat], at: Date.now() };
    return true;
  }
}
