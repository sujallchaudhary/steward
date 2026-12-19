import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { type DB, type Embedder, createNote, embeddings, indexMemory, indexProgress, relatedToNote, semanticSearch, updateNote, updateProfile } from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

/** Deterministic fake: words → concept buckets (a tiny "synonym" table makes meaning-ish matches testable). */
const CONCEPTS: Record<string, string> = { tutor: "teach", teaching: "teach", teach: "teach", lessons: "teach", maths: "math", math: "math", arithmetic: "math", kids: "child", children: "child", child: "child", postgres: "db", database: "db", mongo: "db" };
function fakeEmbedder(model = "fake:v1", size = 512): Embedder & { calls: number } {
  const e = {
    model,
    dims: size,
    calls: 0,
    async embed(texts: string[]) {
      e.calls++;
      return texts.map((t) => {
        const v = new Array<number>(size).fill(0);
        for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) {
          const c = CONCEPTS[w] ?? w;
          let h = 0;
          for (const ch of c) h = (h * 31 + ch.charCodeAt(0)) % size;
          v[h]! += 1;
        }
        const n = Math.hypot(...v) || 1;
        return v.map((x) => x / n);
      });
    },
  };
  return e;
}

let db: DB;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

describe("semantic memory", () => {
  it("indexes notes, re-indexes only what changed, and keeps models apart", async () => {
    const e = fakeEmbedder();
    const tutor = await createNote(db, { kind: "idea", title: "AI tutor for kids", body: "Teaching maths through stories" });
    await createNote(db, { kind: "decision", title: "Use Postgres", rationale: "one database, real joins" });
    expect(await indexMemory(db, e)).toBe(2);
    expect(await indexMemory(db, e)).toBe(0); // nothing changed
    await updateNote(db, tutor.id, { body: "Teaching maths through stories, voice first" });
    expect(await indexMemory(db, e)).toBe(1); // only the edited note

    const other = fakeEmbedder("fake:v2");
    expect(await indexMemory(db, other)).toBe(2); // a new model gets its own vectors
    expect((await db.select().from(embeddings)).length).toBe(4);
  });

  it("finds by meaning without shared keywords, and links related ideas", async () => {
    const e = fakeEmbedder();
    const hits = await semanticSearch(db, e, "lessons in arithmetic for children");
    expect(hits[0]?.title).toBe("idea: AI tutor for kids");

    const cross = await createNote(db, { kind: "idea", title: "Math games app", body: "arithmetic practice for children" });
    await indexMemory(db, e);
    const related = await relatedToNote(db, e.model, cross.id);
    expect(related[0]?.title).toBe("idea: AI tutor for kids");
    expect(related.some((r) => r.title.includes("Postgres"))).toBe(false); // unrelated stays out
  });

  it("stores other vector sizes apart (fixed 1024-dim models) and searches them the same way", async () => {
    const wide = fakeEmbedder("fake:wide:1024", 1024);
    const before = await indexProgress(db, wide.model);
    expect(before.indexed).toBe(0);
    expect(before.total).toBeGreaterThan(0);
    const n = await indexMemory(db, wide);
    expect(n).toBe(before.total);
    expect(await indexProgress(db, wide.model)).toEqual({ indexed: before.total, total: before.total });
    const rows = await db.select().from(embeddings).where(eq(embeddings.model, wide.model));
    expect(rows.every((r) => r.embedding === null && r.embeddingAny?.length === 1024)).toBe(true);
    // 512-dim models keep using the original column.
    const narrow = await db.select().from(embeddings).where(eq(embeddings.model, "fake:v1"));
    expect(narrow.every((r) => r.embedding?.length === 512 && r.embeddingAny === null)).toBe(true);

    const hits = await semanticSearch(db, wide, "lessons in arithmetic for children");
    expect(hits[0]?.title).toBe("idea: AI tutor for kids");
    const tutor = hits[0]!.refId;
    expect((await relatedToNote(db, wide.model, tutor))[0]?.title).toBe("idea: Math games app");
  });

  it("a model switch leaves everything pending for the new model; progress counts up as it indexes", async () => {
    const next = fakeEmbedder("fake:v3");
    const { total } = await indexProgress(db, next.model);
    expect(await indexMemory(db, next, 2)).toBe(2);
    expect(await indexProgress(db, next.model)).toEqual({ indexed: 2, total });
    while ((await indexMemory(db, next, 2)) > 0);
    expect(await indexProgress(db, next.model)).toEqual({ indexed: total, total });
  });

  it("rejects vectors of the wrong size for a model with a known size", async () => {
    const liar: Embedder = { model: "fake:liar:512", dims: 512, embed: async (texts) => texts.map(() => new Array<number>(384).fill(0.1)) };
    await expect(indexMemory(db, liar)).rejects.toThrow(/384 dims, expected 512/);
  });
});
