/**
 * Photo attachments for the dashboard chat: an attach button, a thumbnail strip, and
 * `filesToPayload` (File[] → the `images` of POST /api/chat).
 *
 * Wiring (Chat.tsx):
 *   const att = useImageAttachments();
 *   <ImageThumbnails files={att.files} onRemove={att.remove} />
 *   <ImageAttachButton onFiles={att.add} count={att.files.length} disabled={send.isPending} />
 *   // optional: <textarea onPaste={(e) => att.add(imagesFromClipboard(e.clipboardData))} />
 *   const images = await filesToPayload(att.files); // throws ImageAttachError (show its message)
 *   api.post<ChatResponse>("/api/chat", { text, images } satisfies ChatRequest); att.clear();
 *
 * Large photos are downscaled here (canvas, no dependency) to Claude's high-resolution limit
 * (2576 px on the long edge) and kept under the server's 5 MB cap. Images are never stored.
 */
import { ImagePlus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { CHAT_IMAGE_TYPES, type ChatImagePayload, type ChatImageType, MAX_CHAT_IMAGES, MAX_CHAT_IMAGE_BYTES } from "@/lib/api";
import { cn } from "@/lib/utils";

/** Longest edge Claude looks at (larger images are downscaled by the API anyway). */
export const MAX_IMAGE_EDGE = 2576;

/** A problem with an attachment, with a message fit to show the user. */
export class ImageAttachError extends Error {}

const isChatImageType = (t: string): t is ChatImageType => (CHAT_IMAGE_TYPES as readonly string[]).includes(t);

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(new ImageAttachError("Couldn't read that image."));
    r.readAsDataURL(blob);
  });
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

/** Downscale to MAX_IMAGE_EDGE and re-encode until it fits MAX_CHAT_IMAGE_BYTES (PNG first for screenshots, then JPEG). */
async function shrink(file: File): Promise<{ blob: Blob; type: ChatImageType }> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new ImageAttachError(`Couldn't open "${file.name}". Try a PNG or JPEG.`);
  });
  try {
    for (const edge of [MAX_IMAGE_EDGE, 2048, 1568, 1024]) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const g = canvas.getContext("2d");
      if (!g) break;
      g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (file.type === "image/png") {
        const png = await encode(canvas, "image/png");
        if (png && png.size <= MAX_CHAT_IMAGE_BYTES) return { blob: png, type: "image/png" };
      }
      for (const q of [0.9, 0.8, 0.7]) {
        const jpeg = await encode(canvas, "image/jpeg", q);
        if (jpeg && jpeg.size <= MAX_CHAT_IMAGE_BYTES) return { blob: jpeg, type: "image/jpeg" };
      }
    }
  } finally {
    bitmap.close();
  }
  throw new ImageAttachError(`"${file.name}" is too large to send. Try a smaller image.`);
}

async function needsShrink(file: File): Promise<boolean> {
  if (file.size > MAX_CHAT_IMAGE_BYTES) return true;
  if (file.type === "image/gif") return false; // keep GIFs as they are (Claude reads the first frame)
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return false; // let the server explain what's wrong with it
  const big = Math.max(bitmap.width, bitmap.height) > MAX_IMAGE_EDGE;
  bitmap.close();
  return big;
}

/** Turn attached files into the `images` of a chat request. Throws ImageAttachError with a friendly message. */
export async function filesToPayload(files: File[]): Promise<ChatImagePayload[]> {
  if (files.length > MAX_CHAT_IMAGES) throw new ImageAttachError(`Attach up to ${MAX_CHAT_IMAGES} images per message.`);
  const out: ChatImagePayload[] = [];
  for (const file of files) {
    if (!isChatImageType(file.type)) throw new ImageAttachError(`"${file.name}" isn't a PNG, JPEG, WebP or GIF image.`);
    if (await needsShrink(file)) {
      const { blob, type } = await shrink(file);
      out.push({ data: await toBase64(blob), mediaType: type });
    } else {
      out.push({ data: await toBase64(file), mediaType: file.type });
    }
  }
  return out;
}

/** Image files from a paste event's clipboard (screenshots), for `add`. */
export function imagesFromClipboard(data: DataTransfer | null): File[] {
  return Array.from(data?.files ?? []).filter((f) => isChatImageType(f.type));
}

/** Attachment state: add (keeps image types, up to the limit), remove, clear, and the last problem. */
export function useImageAttachments(max = MAX_CHAT_IMAGES) {
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<string | null>(null);
  const add = useCallback(
    (incoming: File[] | FileList) => {
      const list = Array.from(incoming);
      if (!list.length) return;
      const images = list.filter((f) => isChatImageType(f.type));
      setFiles((prev) => {
        const next = [...prev, ...images].slice(0, max);
        setError(
          images.length < list.length
            ? "Only PNG, JPEG, WebP and GIF images can be attached."
            : prev.length + images.length > max
              ? `Up to ${max} images per message.`
              : null,
        );
        return next;
      });
    },
    [max],
  );
  const remove = useCallback((i: number) => {
    setFiles((prev) => prev.filter((_, j) => j !== i));
    setError(null);
  }, []);
  const clear = useCallback(() => {
    setFiles([]);
    setError(null);
  }, []);
  return { files, add, remove, clear, error, setError, full: files.length >= max };
}

/** The paperclip-style button that opens the file picker. */
export function ImageAttachButton({
  onFiles,
  count = 0,
  max = MAX_CHAT_IMAGES,
  disabled,
  className,
}: {
  onFiles: (files: File[]) => void;
  count?: number;
  max?: number;
  disabled?: boolean;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const full = count >= max;
  const label = full ? `Up to ${max} images per message` : "Attach images";
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={CHAT_IMAGE_TYPES.join(",")}
        multiple
        hidden
        onChange={(e) => {
          onFiles(Array.from(e.target.files ?? []));
          e.target.value = ""; // picking the same file again still fires
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        title={label}
        disabled={disabled || full}
        onClick={() => input.current?.click()}
        className={cn("text-muted-foreground hover:text-foreground", className)}
      >
        <ImagePlus />
      </Button>
    </>
  );
}

/** Thumbnails of the attached images, each with a remove button. Renders nothing when empty. */
export function ImageThumbnails({ files, onRemove, className }: { files: File[]; onRemove?: (index: number) => void; className?: string }) {
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  if (!files.length) return null;
  return (
    <ul className={cn("flex flex-wrap gap-2", className)} aria-label="Attached images">
      {files.map((f, i) => (
        <li key={`${f.name}-${f.size}-${i}`} className="group relative size-14 overflow-hidden rounded-md border bg-muted">
          <img src={urls[i]} alt={f.name} className="size-full object-cover" />
          {onRemove && (
            <button
              type="button"
              onClick={() => onRemove(i)}
              aria-label={`Remove ${f.name}`}
              className="absolute top-0.5 right-0.5 flex size-5 items-center justify-center rounded-full border bg-background/90 text-muted-foreground shadow-xs transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <X className="size-3" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
