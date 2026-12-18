/**
 * Dashboard chat requests with photos (`POST /api/chat`): JSON `{ text, images: [{ data, mediaType? }] }`
 * (base64 or a data: URL) or multipart form data (`text` + `images` files). Up to 4 images, PNG /
 * JPEG / WebP / GIF (checked from the bytes), ≤ 5 MB each. Nothing is stored here: the images go to
 * the agent for this turn only. The dashboard downscales large photos before sending
 * (apps/web/src/components/ImageAttach.tsx); the server has no image library, so it rejects instead.
 */
import { type ChatImage, IMAGE_MEDIA_TYPES, ImageError, MAX_CHAT_IMAGES, MAX_IMAGE_BYTES, chatImageFromBase64, toChatImage } from "@steward/brain";
import type { Context } from "hono";
import { z } from "zod";

export const MAX_CHAT_TEXT = 8_000;
/** Request body cap for /api/chat: 4 base64 images of 5 MB plus text and JSON overhead. */
export const CHAT_BODY_LIMIT = Math.ceil((MAX_CHAT_IMAGES * MAX_IMAGE_BYTES * 4) / 3) + 256 * 1024;

const tooMany = () => new ImageError(`I can look at up to ${MAX_CHAT_IMAGES} images per message.`);
const badType = () => new ImageError("I can read PNG, JPEG, WebP or GIF images. Could you send it in one of those formats?");
const isImageType = (t: string) => (IMAGE_MEDIA_TYPES as readonly string[]).includes(t.toLowerCase());

const JsonBody = z.object({
  text: z.string().max(MAX_CHAT_TEXT).default(""),
  images: z
    .array(z.object({ data: z.string().min(1), mediaType: z.string().optional() }))
    .optional(),
});

/** The text and validated images of a chat request. Throws ImageError (a 400 with a friendly message). */
export async function readChatRequest(c: Context): Promise<{ text: string; images: ChatImage[] }> {
  let text = "";
  let images: ChatImage[] = [];
  if ((c.req.header("content-type") ?? "").startsWith("multipart/form-data")) {
    const form = await c.req.parseBody({ all: true });
    text = typeof form.text === "string" ? form.text : "";
    const files = [form.images, form["images[]"], form.image].flat().filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f);
    if (files.length > MAX_CHAT_IMAGES) throw tooMany();
    images = [];
    for (const f of files) {
      if (f.type && !isImageType(f.type)) throw badType();
      if (f.size > MAX_IMAGE_BYTES) throw new ImageError(`"${f.name.slice(0, 60)}" is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Could you send a smaller one?`);
      images.push(toChatImage(new Uint8Array(await f.arrayBuffer())));
    }
  } else {
    const parsed = JsonBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ImageError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    text = parsed.data.text;
    const raw = parsed.data.images ?? [];
    if (raw.length > MAX_CHAT_IMAGES) throw tooMany();
    images = raw.map((i) => {
      if (i.mediaType && !isImageType(i.mediaType)) throw badType();
      return chatImageFromBase64(i.data);
    });
  }
  if (text.length > MAX_CHAT_TEXT) throw new ImageError(`text: at most ${MAX_CHAT_TEXT} characters`);
  if (!text.trim() && !images.length) throw new ImageError("text: write a message or attach an image");
  return { text, images };
}
