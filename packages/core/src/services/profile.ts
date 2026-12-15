import { eq } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { DEFAULT_SETTINGS, type ProfileSettings, profile } from "../db/schema.ts";
import { isValidTimezone } from "../time.ts";

export type Profile = typeof profile.$inferSelect;

export async function getProfile(db: DB): Promise<Profile> {
  const [row] = await db.select().from(profile).where(eq(profile.id, 1));
  if (row) return row;
  await db.insert(profile).values({ id: 1 }).onConflictDoNothing();
  const [created] = await db.select().from(profile).where(eq(profile.id, 1));
  return created!;
}

export interface ProfilePatch {
  timezone?: string;
  manualMd?: string;
  settings?: Partial<ProfileSettings>;
  onboardedAt?: Date | null;
}

export async function updateProfile(db: DB, patch: ProfilePatch): Promise<Profile> {
  const current = await getProfile(db);
  if (patch.timezone !== undefined && !isValidTimezone(patch.timezone)) {
    throw new Error(`Unknown timezone "${patch.timezone}". Use an IANA name like "Asia/Kolkata".`);
  }
  const settings = patch.settings
    ? { ...DEFAULT_SETTINGS, ...current.settings, ...patch.settings }
    : undefined;
  const [row] = await db
    .update(profile)
    .set({
      ...(patch.timezone !== undefined && { timezone: patch.timezone }),
      ...(patch.manualMd !== undefined && { manualMd: patch.manualMd }),
      ...(settings && { settings }),
      ...(patch.onboardedAt !== undefined && { onboardedAt: patch.onboardedAt }),
    })
    .where(eq(profile.id, 1))
    .returning();
  return row!;
}
