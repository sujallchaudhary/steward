/**
 * Settings → General → Public address (optional). Steward works out its address from the browser
 * (public-url.ts on the server), so most people leave this empty; it shows what's detected now and
 * what was used last, which is what sign-in links sent in chat use.
 */
import { useQuery } from "@tanstack/react-query";
import { type PublicUrlView, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { ConfigForm } from "./ConfigForm.tsx";

export function PublicAddressSettings({ id }: { id?: string }) {
  const { data } = useQuery({ queryKey: ["public-url"], queryFn: () => api.get<PublicUrlView>("/api/public-url") });
  const mono = (t: string) => <span className="font-mono text-foreground">{t}</span>;
  return (
    <div id={id} className="scroll-mt-20">
      <ConfigForm
        section="server"
        submitLabel="Save address"
        title="Public address"
        description="Where you reach Steward: used for Google and connected-app sign-ins and for sign-in links sent in chat. Steward detects it from the address you open the dashboard at, including a domain behind your own reverse proxy."
        hint="Optional. Most people leave it empty."
      >
        {data && (
          <dl className="grid gap-1 text-xs leading-relaxed text-muted-foreground sm:grid-cols-[max-content_1fr] sm:gap-x-3">
            <dt>Detected</dt>
            <dd>{data.detected ? mono(data.detected) : "Not detected for this request"} (the address you're using now)</dd>
            <dt>Last used</dt>
            <dd>
              {data.lastSeen ? (
                <>
                  {mono(data.lastSeen.origin)}
                  {data.lastSeen.at ? ` (${relative(data.lastSeen.at)})` : ""}
                </>
              ) : (
                "Nothing yet"
              )}
            </dd>
            <dt>Links in chat use</dt>
            <dd>{mono(data.background)}</dd>
          </dl>
        )}
      </ConfigForm>
    </div>
  );
}
