/**
 * Minimal ActivityWatch REST client. The active-window query (window events intersected with
 * not-AFK periods) follows 8bitgentleman/activitywatch-mcp-server (MIT); fetch instead of axios.
 */
export interface AwEvent {
  timestamp: string;
  duration: number;
  data: Record<string, unknown>;
}

export class ActivityWatch {
  constructor(private base = "http://localhost:5600/api/0", private apiKey?: string) {}

  private async req<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}), ...init?.headers },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`ActivityWatch ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  buckets(): Promise<Record<string, { id: string; type: string; last_updated?: string }>> {
    return this.req("/buckets/");
  }

  /** Run AW query statements over one period. Statements must end with ";" and set RETURN. */
  async query(start: Date, end: Date, statements: string[]): Promise<AwEvent[]> {
    const out = await this.req<AwEvent[][]>("/query/", {
      method: "POST",
      body: JSON.stringify({ timeperiods: [`${start.toISOString()}/${end.toISOString()}`], query: statements }),
    });
    return out[0] ?? [];
  }

  /** Active (not-AFK) window events in [start, end). */
  activeWindows(start: Date, end: Date): Promise<AwEvent[]> {
    return this.query(start, end, [
      'window = flood(query_bucket(find_bucket("aw-watcher-window_")));',
      'afk = flood(query_bucket(find_bucket("aw-watcher-afk_")));',
      'not_afk = filter_keyvals(afk, "status", ["not-afk"]);',
      "RETURN = filter_period_intersect(window, not_afk);",
    ]);
  }

  /** Active browser-tab events for one aw-watcher-web bucket. */
  activeWeb(bucketId: string, start: Date, end: Date): Promise<AwEvent[]> {
    const id = JSON.stringify(bucketId);
    return this.query(start, end, [
      `web = flood(query_bucket(${id}));`,
      'afk = flood(query_bucket(find_bucket("aw-watcher-afk_")));',
      'not_afk = filter_keyvals(afk, "status", ["not-afk"]);',
      "RETURN = filter_period_intersect(web, not_afk);",
    ]);
  }
}
