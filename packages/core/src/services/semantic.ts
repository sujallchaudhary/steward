/**
 * Semantic memory: find notes, takeaways and past messages by meaning, not just keywords.
 * Vectors live in our own Postgres (pgvector). The embedder is pluggable (any provider in the
 * embedding catalog, apps/server/src/integrations/embeddings.ts); each vector records its model, so
 * switching models never mixes incompatible vectors. 512-dim vectors go in `embedding`, any other
 * size in `embedding_any`; every query filters by model first.
 */
import { createHash } from "node:crypto";
import { and, cosineDistance, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { EMBEDDING_DIMS, embeddings, learningItems, messages, notes } from "../db/schema.ts";

export interface Embedder {
  /** Model id stored with each vector, e.g. "bedrock:amazon.titan-embed-text-v2:0:512". */
  model: string;
  /** Expected vector size. Omitted = whatever the model returns (an OpenAI-compatible server's model). */
  dims?: number;
  embed(texts: string[], purpose: "document" | "query"): Promise<number[][]>;
}

export type IndexedKind = "note" | "learning" | "message";
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);

interface Doc {
  kind: IndexedKind;
  refId: string;
  text: string;
}

/** Everything semantic memory covers: live notes, learning takeaways, recent longer user messages. */
async function memoryDocs(db: DB): Promise<Doc[]> {
  const docs: Doc[] = [];
  for (const n of await db.select().from(notes).where(eq(notes.archived, false))) {
    docs.push({ kind: "note", refId: n.id, text: [n.title, n.body, n.rationale ? `Why: ${n.rationale}` : "", n.tags.join(" ")].filter(Boolean).join("\n") });
  }
  for (const i of await db.select().from(learningItems).where(isNotNull(learningItems.takeaway))) {
    docs.push({ kind: "learning", refId: i.id, text: `${i.title}\nTakeaway: ${i.takeaway}` });
  }
  const since = new Date(Date.now() - 180 * 86_400_000);
  for (const m of await db.select().from(messages).where(and(eq(messages.role, "user"), gt(messages.createdAt, since))).orderBy(desc(messages.id)).limit(500)) {
    if (m.content.length >= 40) docs.push({ kind: "message", refId: String(m.id), text: m.content });
  }
  return docs;
}

async function storedHashes(db: DB, model: string): Promise<Map<string, string>> {
  const rows = await db.select({ kind: embeddings.kind, refId: embeddings.refId, h: embeddings.contentHash }).from(embeddings).where(eq(embeddings.model, model));
  return new Map(rows.map((e) => [`${e.kind}:${e.refId}`, e.h]));
}

/** What should be embedded right now (new or changed since its last vector for this model). */
async function pendingDocs(db: DB, model: string, limit: number): Promise<Doc[]> {
  const existing = await storedHashes(db, model);
  return (await memoryDocs(db)).filter((d) => existing.get(`${d.kind}:${d.refId}`) !== hash(d.text)).slice(0, limit);
}

/** How far indexing is for a model: up-to-date vectors out of everything memory covers. */
export async function indexProgress(db: DB, model: string): Promise<{ indexed: number; total: number }> {
  const [existing, docs] = await Promise.all([storedHashes(db, model), memoryDocs(db)]);
  return { indexed: docs.filter((d) => existing.get(`${d.kind}:${d.refId}`) === hash(d.text)).length, total: docs.length };
}

/** Rough token count of what `indexMemory` would send next (for budget checks before a batch). */
export async function pendingIndexChars(db: DB, model: string, limit = 64): Promise<number> {
  return (await pendingDocs(db, model, limit)).reduce((n, d) => n + Math.min(d.text.length, 8000), 0);
}

/** Embed up to `limit` new/changed docs. Returns how many were (re)indexed. */
export async function indexMemory(db: DB, embedder: Embedder, limit = 64): Promise<number> {
  const docs = await pendingDocs(db, embedder.model, limit);
  if (!docs.length) return 0;
  const vectors = await embedder.embed(
    docs.map((d) => d.text.slice(0, 8000)),
    "document",
  );
  for (const [i, d] of docs.entries()) {
    const v = vectors[i];
    if (!v?.length || (embedder.dims !== undefined && v.length !== embedder.dims)) {
      throw new Error(`embedder returned ${v?.length ?? 0} dims, expected ${embedder.dims ?? "a vector"}`);
    }
    const vec = v.length === EMBEDDING_DIMS ? { embedding: v, embeddingAny: null } : { embedding: null, embeddingAny: v };
    const values = { kind: d.kind, refId: d.refId, model: embedder.model, contentHash: hash(d.text), ...vec };
    await db
      .insert(embeddings)
      .values(values)
      .onConflictDoUpdate({ target: [embeddings.kind, embeddings.refId, embeddings.model], set: { contentHash: values.contentHash, ...vec } });
  }
  return docs.length;
}

/** The stored vector, whichever column holds it (one model never uses both). */
const vectorCol = sql`coalesce(${embeddings.embedding}, ${embeddings.embeddingAny})`;
const distanceTo = (v: number[]) => sql<number>`${cosineDistance(vectorCol, v)}`;

async function storedVector(db: DB, kind: IndexedKind, refId: string, model: string): Promise<number[] | undefined> {
  const [self] = await db
    .select({ e: embeddings.embedding, any: embeddings.embeddingAny })
    .from(embeddings)
    .where(and(eq(embeddings.kind, kind), eq(embeddings.refId, refId), eq(embeddings.model, model)));
  return self ? (self.e ?? self.any ?? undefined) : undefined;
}

export interface MemoryHit {
  kind: IndexedKind;
  refId: string;
  similarity: number;
  title: string;
  text: string;
  createdAt: Date;
}

async function hydrate(db: DB, rows: Array<{ kind: IndexedKind; refId: string; distance: number }>): Promise<MemoryHit[]> {
  const noteIds = rows.filter((r) => r.kind === "note").map((r) => r.refId);
  const itemIds = rows.filter((r) => r.kind === "learning").map((r) => r.refId);
  const msgIds = rows.filter((r) => r.kind === "message").map((r) => Number(r.refId));
  const [ns, is, ms] = await Promise.all([
    noteIds.length ? db.select().from(notes).where(inArray(notes.id, noteIds)) : [],
    itemIds.length ? db.select().from(learningItems).where(inArray(learningItems.id, itemIds)) : [],
    msgIds.length ? db.select().from(messages).where(inArray(messages.id, msgIds)) : [],
  ]);
  return rows.flatMap((r): MemoryHit[] => {
    const similarity = Math.round((1 - r.distance) * 100) / 100;
    if (r.kind === "note") {
      const n = ns.find((x) => x.id === r.refId);
      return n ? [{ kind: "note", refId: n.id, similarity, title: `${n.kind}: ${n.title}`, text: [n.body, n.rationale && `why: ${n.rationale}`].filter(Boolean).join(" | "), createdAt: n.createdAt }] : [];
    }
    if (r.kind === "learning") {
      const i = is.find((x) => x.id === r.refId);
      return i ? [{ kind: "learning", refId: i.id, similarity, title: `learned: ${i.title}`, text: i.takeaway ?? "", createdAt: i.finishedAt ?? i.createdAt }] : [];
    }
    const m = ms.find((x) => String(x.id) === r.refId);
    return m ? [{ kind: "message", refId: r.refId, similarity, title: "you said", text: m.content.slice(0, 300), createdAt: m.createdAt }] : [];
  });
}

/** Nearest memories to a query (cosine similarity), optionally by kind. */
export async function semanticSearch(
  db: DB,
  embedder: Embedder,
  query: string,
  opts: { kinds?: IndexedKind[]; limit?: number; minSimilarity?: number } = {},
): Promise<MemoryHit[]> {
  const [q] = await embedder.embed([query], "query");
  if (!q) return [];
  const distance = distanceTo(q);
  const conds = [eq(embeddings.model, embedder.model)];
  if (opts.kinds?.length) conds.push(inArray(embeddings.kind, opts.kinds));
  const rows = await db
    .select({ kind: embeddings.kind, refId: embeddings.refId, distance })
    .from(embeddings)
    .where(and(...conds))
    .orderBy(distance)
    .limit(opts.limit ?? 8);
  return (await hydrate(db, rows)).filter((h) => h.similarity >= (opts.minSimilarity ?? 0.3));
}

/** Memories related to an existing note (uses its stored vector: no embedding call). */
export async function relatedToNote(db: DB, model: string, noteId: string, limit = 6): Promise<MemoryHit[]> {
  const self = await storedVector(db, "note", noteId, model);
  if (!self) return [];
  const distance = distanceTo(self);
  const rows = await db
    .select({ kind: embeddings.kind, refId: embeddings.refId, distance })
    .from(embeddings)
    .where(and(eq(embeddings.model, model), sql`not (${embeddings.kind} = 'note' and ${embeddings.refId} = ${noteId})`))
    .orderBy(distance)
    .limit(limit);
  return (await hydrate(db, rows)).filter((h) => h.similarity >= 0.3);
}

/**
 * The notes nearest to a learning item's takeaway (uses its stored vector: no embedding call).
 * Empty until the item has been indexed for this model.
 */
export async function relatedToItem(db: DB, model: string, itemId: string, limit = 1): Promise<MemoryHit[]> {
  const self = await storedVector(db, "learning", itemId, model);
  if (!self) return [];
  const distance = distanceTo(self);
  const rows = await db
    .select({ kind: embeddings.kind, refId: embeddings.refId, distance })
    .from(embeddings)
    .where(and(eq(embeddings.model, model), eq(embeddings.kind, "note")))
    .orderBy(distance)
    .limit(limit);
  return (await hydrate(db, rows)).filter((h) => h.similarity >= 0.3);
}
