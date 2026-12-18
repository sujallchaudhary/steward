/**
 * Settings card for meeting prep (people feature): how long before a meeting with other people the
 * brief arrives (0 = off), and whether it may include a few web highlights about an attendee's
 * company (only when Exa is connected; counted in the background allowance).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { type Settings, type SettingsResponse, api } from "../lib/api.ts";
import { Card, CardTitle, ErrorNote, Select, Spinner } from "./ui.tsx";

const OPTIONS = [
  { value: 0, label: "Off" },
  { value: 10, label: "10 minutes before" },
  { value: 15, label: "15 minutes before" },
  { value: 30, label: "30 minutes before" },
  { value: 60, label: "1 hour before" },
  { value: 120, label: "2 hours before" },
];

export function PeopleSettings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api.get<SettingsResponse>("/api/settings") });
  const save = useMutation({
    mutationFn: (settings: Partial<Settings>) => api.patch<SettingsResponse>("/api/settings", { settings }),
    onSuccess: (data) => qc.setQueryData(["settings"], data),
  });
  const s = q.data?.settings;
  const minutes = s?.meetingPrepMinutes ?? 30;
  const web = s?.meetingPrepWeb ?? true;
  const options = OPTIONS.some((o) => o.value === minutes) ? OPTIONS : [...OPTIONS, { value: minutes, label: `${minutes} minutes before` }];
  return (
    <Card>
      <CardTitle icon={<CalendarClock />} description="A short brief before each meeting with other people: who they are, last contact, open promises, related notes.">
        Meeting prep
      </CardTitle>
      {q.isLoading ? (
        <Spinner />
      ) : (
        <div className="grid gap-4">
          <div className="grid gap-1.5 sm:grid-cols-[1fr_14rem] sm:items-center sm:gap-4">
            <Label htmlFor="meeting-prep-minutes">Send the brief</Label>
            <Select
              id="meeting-prep-minutes"
              value={minutes}
              disabled={save.isPending}
              onChange={(e) => save.mutate({ meetingPrepMinutes: Number(e.target.value) })}
            >
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <Label htmlFor="meeting-prep-web">Look up their company</Label>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Adds 2–3 web highlights about an attendee's company (work email domains only). Needs Exa under Connectors; counts toward the background allowance.
              </p>
            </div>
            <Switch id="meeting-prep-web" checked={web} disabled={save.isPending || minutes === 0} onCheckedChange={(v) => save.mutate({ meetingPrepWeb: v })} />
          </div>
          <ErrorNote error={q.error ?? save.error} />
        </div>
      )}
    </Card>
  );
}
