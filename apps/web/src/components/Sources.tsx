import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Rss, Trash2 } from "lucide-react";
import { useState } from "react";
import { type Feed, type Track, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Button, Card, CardTitle, Empty, ErrorNote, Input, Select } from "./ui.tsx";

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
        icon={<Rss className="size-4 text-orange-500" />}
        action={<Button size="sm" onClick={() => run.mutate()} loading={run.isPending} disabled={!feeds.length}>Run digest now</Button>}
      >
        Discovery sources
      </CardTitle>
      <p className="-mt-2 mb-3 text-xs text-stone-500 dark:text-stone-400">
        Once a week Steward picks at most 4 items for your tracks plus 1 surprise from these feeds. They wait for your OK above.
      </p>
      {run.data && <p className="mb-2 text-xs text-stone-500">Digest: {run.data.result}</p>}
      {feeds.length ? (
        <ul className="mb-3 divide-y divide-stone-100 dark:divide-stone-800">
          {feeds.map((f) => (
            <li key={f.id} className="flex items-center gap-2 py-1.5 text-sm">
              <span className="min-w-0 flex-1">
                <span className="block truncate">{f.title}</span>
                <span className="block truncate text-xs text-stone-500">
                  {f.lastError ? <span className="text-red-600">⚠ {f.lastError}</span> : f.lastFetchedAt ? `fetched ${relative(f.lastFetchedAt)}` : "not fetched yet"}
                  {f.trackId && ` · ${tracks.find((t) => t.id === f.trackId)?.title ?? "track"}`}
                </span>
              </span>
              <button className="text-stone-300 hover:text-red-500" onClick={() => remove.mutate(f.id)} aria-label={`Remove ${f.title}`}>
                <Trash2 className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>No sources yet. Try: {EXAMPLES.join(" · ")}</Empty>
      )}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim()) add.mutate();
        }}
      >
        <Input className="min-w-56 flex-[2]" placeholder="RSS / Atom feed URL" value={url} onChange={(e) => setUrl(e.target.value)} />
        <Select className="w-40 flex-1" value={trackId} onChange={(e) => setTrackId(e.target.value)} aria-label="Track">
          <option value="">Any track</option>
          {tracks.filter((t) => t.status === "active").map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
        </Select>
        <Button type="submit" loading={add.isPending} disabled={!url.trim()}>Add</Button>
      </form>
      <ErrorNote error={add.error ?? remove.error ?? run.error} />
    </Card>
  );
}
