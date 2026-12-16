/**
 * Baileys auth state in Postgres (`whatsapp_auth`), each record AES-GCM encrypted with APP_SECRET.
 * Same record layout as Baileys' useMultiFileAuthState ("creds" plus "<type>:<id>" Signal keys).
 * Pattern (encrypted session in Postgres rather than files) from nod; no code copied.
 */
import { type AuthenticationCreds, type AuthenticationState, BufferJSON, type SignalDataTypeMap, initAuthCreds, proto } from "baileys";
import { type DB, whatsappAuth } from "@steward/core";
import { eq, inArray, sql } from "drizzle-orm";
import { decryptJson, encryptJson } from "../crypto.ts";

const CREDS = "creds";

export interface PgAuthState {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}

export async function usePgAuthState(db: DB, secret: string): Promise<PgAuthState> {
  // BufferJSON keeps Buffers/Uint8Arrays intact through JSON.
  const seal = (value: unknown) => encryptJson(secret, JSON.stringify(value, BufferJSON.replacer));
  const open = (blob: string): unknown => JSON.parse(decryptJson<string>(secret, blob), BufferJSON.reviver);

  const [credRow] = await db.select().from(whatsappAuth).where(eq(whatsappAuth.id, CREDS));
  const creds: AuthenticationCreds = credRow ? (open(credRow.dataEnc) as AuthenticationCreds) : initAuthCreds();

  const upsert = async (rows: Array<{ id: string; dataEnc: string }>) => {
    if (!rows.length) return;
    await db
      .insert(whatsappAuth)
      .values(rows)
      .onConflictDoUpdate({ target: whatsappAuth.id, set: { dataEnc: sql`excluded.data_enc`, updatedAt: sql`now()` } });
  };

  return {
    state: {
      creds,
      keys: {
        async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
          const out: { [id: string]: SignalDataTypeMap[T] } = {};
          if (!ids.length) return out;
          const rows = await db.select().from(whatsappAuth).where(inArray(whatsappAuth.id, ids.map((id) => `${type}:${id}`)));
          for (const row of rows) {
            const id = row.id.slice(type.length + 1);
            let value = open(row.dataEnc);
            if (type === "app-state-sync-key" && value) value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
            out[id] = value as SignalDataTypeMap[T];
          }
          return out;
        },
        async set(data) {
          const writes: Array<{ id: string; dataEnc: string }> = [];
          const deletes: string[] = [];
          for (const type of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            for (const [id, value] of Object.entries(data[type] ?? {})) {
              if (value) writes.push({ id: `${type}:${id}`, dataEnc: seal(value) });
              else deletes.push(`${type}:${id}`);
            }
          }
          await db.transaction(async (tx) => {
            if (writes.length) {
              await tx
                .insert(whatsappAuth)
                .values(writes)
                .onConflictDoUpdate({ target: whatsappAuth.id, set: { dataEnc: sql`excluded.data_enc`, updatedAt: sql`now()` } });
            }
            if (deletes.length) await tx.delete(whatsappAuth).where(inArray(whatsappAuth.id, deletes));
          });
        },
      },
    },
    saveCreds: () => upsert([{ id: CREDS, dataEnc: seal(creds) }]),
  };
}

/** Forget the linked device (after a logout, or when the owner unlinks). */
export async function clearPgAuthState(db: DB): Promise<void> {
  await db.delete(whatsappAuth);
}
