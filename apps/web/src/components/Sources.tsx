import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Play, Rss, Trash2 } from "lucide-react";
import { useState } from "react";
import { Button as UIButton } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type Feed, type Track, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, Select } from "./ui.tsx";

const EXAMPLES = [
  "https://hnrss.org/best",
  "https://rss.arxiv.org/rss/cs.AI",
  "https://www.youtube.com/feeds/videos.xml?channel_id=…",
];

/** Discovery sources for the weekly digest (≤4 track picks + 1 serendipity, each needs your OK). */
export function Sources({ tracks }: { tracks: Track[] }) {
  const qc = useQueryClient();
  const { data: feeds = [] } = useQuery({ queryKey: ["feeds"], queryFn: () => api.get<Feed[]>("/api/feeds") });
  const [url, setUrl] = useState("");
  const [trackId, setTrackId] = useState("");
  const add = useMutation({
    mutationFn: () => api.post("/api/feeds", { url, trackId: trackId || null }),
    onSuccess: () => {
      setUrl("");
      void qc.invalidateQueries({ queryKey: ["feeds"] });
    },
  });
  const remove = useMutation({ mutationFn: (id: string) => api.del(`/api/feeds/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ["feeds"] }) });
  const run = useMutation({ mutationFn: () => api.post<{ result: string }>("/api/rituals/digest/run"), onSuccess: () => qc.invalidateQueries() });
  return (
    <Card>
      <CardTitle
        icon={<Rss />}
        description="Once a week Steward picks at most 4 items for your tracks plus 1 surprise from these feeds. Each waits for your OK."
        action={
          <Button size="sm" onClick={() => run.mutate()} loading={run.isPending} disabled={!feeds.length}>
            {!run.isPending && <Play />} Run digest
          </Button>
        }
      >
        Discovery sources
      </CardTitle>
      {run.data && <p className="mb-3 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">Digest: {run.data.result}</p>}
      {feeds.length ? (
        <ul className="-mx-2 mb-4 divide-y divide-border/60">
          {feeds.map((f) => {
            const track = f.trackId ? (tracks.find((t) => t.id === f.trackId)?.title ?? "track") : null;
            return (
              <li key={f.id} className="group flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-muted/50">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{f.title}</p>
                  <p className="flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
                    {f.lastError ? (
                      <span className="inline-flex min-w-0 items-center gap-1 text-danger">
                        <AlertTriangle className="size-3 shrink-0" />
                        <span className="truncate">{f.lastError}</span>
                      </span>
                    ) : f.lastFetchedAt ? (
                      `Fetched ${relative(f.lastFetchedAt)}`
                    ) : (
                      "Not fetched yet"
                    )}
                  </p>
                </div>
                {track && <Badge className="hidden sm:inline-flex">{track}</Badge>}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <UIButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => remove.mutate(f.id)}
                      aria-label={`Remove ${f.title}`}
                      className="text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-destructive focus-visible:opacity-100"
                    >
                      <Trash2 />
                    </UIButton>
                  </TooltipTrigger>
                  <TooltipContent>Remove source</TooltipContent>
                </Tooltip>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="mb-4 rounded-md border border-dashed px-4 py-5">
          <p className="text-center text-[13px] text-muted-foreground">No sources yet. A few to try:</p>
          <ul className="mt-2 space-y-1 text-center">
            {EXAMPLES.map((e) => (
              <li key={e} className="truncate font-mono text-xs text-muted-foreground">
                {e}
              </li>
            ))}
          </ul>
        </div>
      )}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim()) add.mutate();
        }}
      >
        <Input className="min-w-56 flex-[2]" placeholder="RSS or Atom feed URL" value={url} onChange={(e) => setUrl(e.target.value)} />
        <Select className="w-44" value={trackId} onChange={(e) => setTrackId(e.target.value)} aria-label="Track">
          <option value="">Any track</option>
          {tracks
            .filter((t) => t.status === "active")
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
        </Select>
        <Button type="submit" loading={add.isPending} disabled={!url.trim()}>
          Add source
        </Button>
      </form>
      {(add.error || remove.error || run.error) && (
        <div className="mt-3">
          <ErrorNote error={add.error ?? remove.error ?? run.error} />
        </div>
      )}
    </Card>
  );
}
