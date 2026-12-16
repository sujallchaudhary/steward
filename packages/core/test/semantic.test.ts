import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DB, type Embedder, createNote, embeddings, indexMemory, relatedToNote, semanticSearch, updateNote, updateProfile } from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

/** Deterministic fake: words → concept buckets (a tiny "synonym" table makes meaning-ish matches testable). */
const CONCEPTS: Record<string, string> = { tutor: "teach", teaching: "teach", teach: "teach", lessons: "teach", maths: "math", math: "math", arithmetic: "math", kids: "child", children: "child", child: "child", postgres: "db", database: "db", mongo: "db" };
function fakeEmbedder(model = "fake:v1"): Embedder & { calls: number } {
  const e = {
    model,
    calls: 0,
    async embed(texts: string[]) {
      e.calls++;
      return texts.map((t) => {
        const v = new Array<number>(512).fill(0);
        for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) {
          const c = CONCEPTS[w] ?? w;
          let h = 0;
          for (const ch of c) h = (h * 31 + ch.charCodeAt(0)) % 512;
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
});
