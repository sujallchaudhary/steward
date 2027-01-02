/** Connector credentials, encrypted at rest in the `integrations` table. */
import { type DB, integrations } from "@steward/core";
import { eq } from "drizzle-orm";
import { decryptJson, encryptJson } from "../crypto.ts";

/** "config.<section>" rows hold dashboard-managed settings (see config.ts); "updates" the last update check (updates.ts); "models" the model selection (model-connections.ts); "public_url" the address the owner last used (public-url.ts); "chatgpt" the ChatGPT registration (host id, issued client id; chatgpt-plan.ts). */
export type Provider = "google" | "nace" | "updates" | "models" | "public_url" | "chatgpt" | `config.${string}`;

export interface Integration<T = Record<string, unknown>> {
  provider: Provider;
  status: string;
  credentials: T | null;
  meta: Record<string, unknown>;
  lastSyncAt: Date | null;
}

export class IntegrationStore {
  constructor(private db: DB, private secret: string) {}

  async get<T = Record<string, unknown>>(provider: Provider): Promise<Integration<T> | null> {
    const [row] = await this.db.select().from(integrations).where(eq(integrations.provider, provider));
    if (!row) return null;
    return {
      provider,
      status: row.status,
      credentials: row.credentialsEnc ? decryptJson<T>(this.secret, row.credentialsEnc) : null,
      meta: row.meta,
      lastSyncAt: row.lastSyncAt,
    };
  }

  async save(
    provider: Provider,
    patch: { credentials?: unknown; meta?: Record<string, unknown>; status?: string; lastSyncAt?: Date },
  ): Promise<void> {
    const current = await this.get(provider);
    const values = {
      provider,
      status: patch.status ?? current?.status ?? "connected",
      credentialsEnc:
        patch.credentials !== undefined
          ? encryptJson(this.secret, patch.credentials)
          : current?.credentials
            ? encryptJson(this.secret, current.credentials)
            : null,
      meta: { ...(current?.meta ?? {}), ...(patch.meta ?? {}) },
      lastSyncAt: patch.lastSyncAt ?? current?.lastSyncAt ?? null,
    };
    await this.db.insert(integrations).values(values).onConflictDoUpdate({ target: integrations.provider, set: values });
  }

  async remove(provider: Provider): Promise<void> {
    await this.db.delete(integrations).where(eq(integrations.provider, provider));
  }
}
