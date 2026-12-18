/**
 * Images in chat (vision): validation and request shapes. Pure code, no model calls.
 *
 * Images arrive from Telegram, WhatsApp or the dashboard for the *current* turn only. They are never
 * stored: the conversation keeps `[photo] caption` plus a short, code-bounded description
 * (`imageNote` in core) written by the fast model in vision.ts.
 *
 * Limits (Claude vision docs): JPEG, PNG, GIF, WebP; ≤ 8000×8000 px; 10 MB base64 per image on the
 * Claude API, 5 MB base64 on Bedrock. Steward takes ≤ 4 images of ≤ 5 MB each per message.
 * Cost: ⌈w/28⌉ × ⌈h/28⌉ input tokens, capped at 4,784 per image on Claude 4.7+ models (larger
 * images are downscaled by the API first).
 */
import type { BetaImageBlockParam } from "@anthropic-ai/sdk/resources/beta/messages";
import type { FilePart } from "ai";

export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** One image for the current turn (base64, no data: prefix). */
export interface ChatImage {
  mediaType: ImageMediaType;
  data: string;
  width?: number;
  height?: number;
}

export const MAX_CHAT_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 8000;
/** Bedrock's per-image limit applies to the base64 string. */
export const BEDROCK_MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
/** Visual-token cap per image on high-resolution models (Claude 4.7 and later). */
export const MAX_IMAGE_TOKENS = 4_784;

/** A problem with an image, with a message fit to show the user. */
export class ImageError extends Error {}

const be16 = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const le16 = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const le24 = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const be32 = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

function jpegSize(b: Uint8Array): { width: number; height: number } | undefined {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const m = b[i + 1]!;
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    // Start-of-frame markers carry the size (not DHT c4, JPG c8, DAC cc).
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: be16(b, i + 5), width: be16(b, i + 7) };
    i += 2 + be16(b, i + 2);
  }
  return undefined;
}

/** The real type (from the file's first bytes, not its name) and, when readable, the pixel size. */
export function sniffImage(b: Uint8Array): { mediaType: ImageMediaType; width?: number; height?: number } | null {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG") return { mediaType: "image/png", ...(b.length >= 24 && { width: be32(b, 16), height: be32(b, 20) }) };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mediaType: "image/jpeg", ...jpegSize(b) };
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return { mediaType: "image/gif", width: le16(b, 6), height: le16(b, 8) };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 " && b.length >= 30) return { mediaType: "image/webp", width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
    if (chunk === "VP8L" && b.length >= 25) {
      const [b0, b1, b2, b3] = [b[21]!, b[22]!, b[23]!, b[24]!];
      return { mediaType: "image/webp", width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    }
    if (chunk === "VP8X" && b.length >= 30) return { mediaType: "image/webp", width: 1 + le24(b, 24), height: 1 + le24(b, 27) };
    return { mediaType: "image/webp" };
  }
  return null;
}

/**
 * Validate one image (type from its bytes, size, dimensions) and turn it into a ChatImage.
 * Throws ImageError with a friendly message.
 */
export function toChatImage(bytes: Uint8Array): ChatImage {
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new ImageError(`That image is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; I can take up to ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Could you send a smaller or compressed one?`);
  }
  const s = sniffImage(bytes);
  if (!s) throw new ImageError("I can read PNG, JPEG, WebP or GIF images. Could you send it in one of those formats?");
  if ((s.width ?? 0) > MAX_IMAGE_SIDE || (s.height ?? 0) > MAX_IMAGE_SIDE) {
    throw new ImageError(`That image is ${s.width}×${s.height} px; the most I can take is ${MAX_IMAGE_SIDE}×${MAX_IMAGE_SIDE}. Could you send a smaller one?`);
  }
  return { mediaType: s.mediaType, data: Buffer.from(bytes).toString("base64"), ...(s.width && s.height && { width: s.width, height: s.height }) };
}

/** Decode a base64 image (optionally a data: URL) and validate it. Throws ImageError. */
export function chatImageFromBase64(data: string): ChatImage {
  const raw = data.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) throw new ImageError("That image didn't come through properly. Could you attach it again?");
  // Check the size before decoding: base64 is 4/3 of the bytes.
  if (raw.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) {
    throw new ImageError(`That image is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Could you send a smaller or compressed one?`);
  }
  return toChatImage(new Uint8Array(Buffer.from(raw, "base64")));
}

/** Input tokens an image costs on Claude: ⌈w/28⌉ × ⌈h/28⌉, capped; unknown size = the cap. */
export function imageTokens(img: Pick<ChatImage, "width" | "height">): number {
  if (!img.width || !img.height) return MAX_IMAGE_TOKENS;
  return Math.min(MAX_IMAGE_TOKENS, Math.ceil(img.width / 28) * Math.ceil(img.height / 28));
}

/** Content blocks for the Claude API (images come before the turn's text). */
export const claudeImageBlocks = (images: ChatImage[]): BetaImageBlockParam[] =>
  images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } }));

/** Image parts for the Vercel AI SDK (file parts with an image media type; the "image" part is deprecated). */
export const aiImageParts = (images: ChatImage[]): FilePart[] => images.map((i) => ({ type: "file", data: i.data, mediaType: i.mediaType }));

/** How a photo turn reads in the conversation: "[photo] caption" / "[3 photos] caption". */
export const photoText = (caption: string, count: number): string =>
  `${count > 1 ? `[${count} photos]` : "[photo]"}${caption.trim() ? ` ${caption.trim()}` : ""}`;
