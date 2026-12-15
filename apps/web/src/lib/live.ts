/** Live updates: the server pushes "something changed" over SSE; we refetch what's on screen. */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

export function useLiveUpdates(): boolean {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      es = new EventSource("/api/events");
      es.addEventListener("ready", () => setConnected(true));
      es.addEventListener("change", () => void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "session" && q.queryKey[0] !== "settings" }));
      es.onerror = () => {
        setConnected(false);
        es?.close();
        retry = setTimeout(open, 5_000); // reconnect; polling still covers the gap
      };
    };
    open();
    return () => {
      clearTimeout(retry);
      es?.close();
    };
  }, [qc]);
  return connected;
}
