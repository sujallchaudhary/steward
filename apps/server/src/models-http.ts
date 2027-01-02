/**
 * /api/models: provider catalog, connections, the active selection and the decision model
 * (contract: model connections API). Mounted on the authenticated /api app; the api middleware
 * emits a live update after every successful mutation.
 */
import { Hono } from "hono";
import { z } from "zod";
import { ModelsError, type ModelsManager } from "./model-connections.ts";

const fieldsSchema = z.record(z.string().max(40), z.string().max(4000));

export function modelsApi(models: () => ModelsManager): Hono {
  const api = new Hono();
  api.onError((err, c) => {
    if (err instanceof ModelsError) return c.json({ error: err.message, ...err.extra }, err.status);
    if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
    throw err;
  });
  const body = async <S extends z.ZodType>(c: { req: { json(): Promise<unknown> } }, schema: S): Promise<z.infer<S>> => {
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new BadRequest(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return parsed.data;
  };

  api.get("/catalog", (c) => {
    c.header("cache-control", "private, max-age=3600");
    return c.json(models().catalog());
  });
  api.get("/", (c) => c.json(models().view()));
  api.post("/connections", async (c) => {
    const b = await body(c, z.object({ provider: z.string().min(1).max(60), label: z.string().max(80).optional(), fields: fieldsSchema.default({}) }));
    return c.json(await models().create(b));
  });
  api.patch("/connections/:id", async (c) => {
    const b = await body(c, z.object({ label: z.string().max(80).optional(), fields: fieldsSchema.optional() }));
    return c.json(await models().update(c.req.param("id"), b));
  });
  api.post("/connections/:id/reload", async (c) => c.json(await models().reload(c.req.param("id"))));
  api.delete("/connections/:id", async (c) => c.json({ ok: true, ...(await models().remove(c.req.param("id"))) }));
  // Continue with ChatGPT (chatgpt-plan.ts): start → the owner signs in → paste the callback address → finish.
  api.post("/chatgpt/start", async (c) => {
    const b = await body(c, z.object({ newAccount: z.boolean().optional(), consent: z.boolean().optional() }));
    // The dashboard open on this machine: Steward also listens on 127.0.0.1:1455 so the sign-in can finish by itself.
    const host = (c.req.header("host") ?? "").toLowerCase().replace(/:\d+$/, "");
    return c.json(await models().chatgptStart({ ...b, sameMachine: ["localhost", "127.0.0.1", "[::1]"].includes(host) }));
  });
  api.post("/chatgpt/finish", async (c) => {
    const b = await body(c, z.object({ url: z.string().min(1).max(8000) }));
    return c.json(await models().chatgptFinish(b.url));
  });
  api.post("/chatgpt/signout", async (c) => {
    const b = await body(c, z.object({ connectionId: z.string().min(1).max(60) }));
    return c.json(await models().chatgptSignOut(b.connectionId));
  });
  api.post("/chatgpt/welcome-seen", async (c) => {
    await models().chatgptWelcomeSeen();
    return c.json({ ok: true });
  });
  api.post("/select", async (c) => {
    const b = await body(c, z.object({ connectionId: z.string().min(1).max(60), model: z.string().min(1).max(200), fastModel: z.string().min(1).max(200).optional() }));
    return c.json(await models().select(b));
  });
  api.post("/check", async (c) => c.json(await models().check()));
  api.post("/key-hint", async (c) => {
    const b = await body(c, z.object({ provider: z.string().min(1).max(60), apiKey: z.string().max(4000) }));
    return c.json(models().keyHint(b.provider, b.apiKey));
  });
  api.post("/decisions", async (c) => {
    const b = await body(c, z.object({ source: z.enum(["auto", "nace", "model"]), connectionId: z.string().max(60).optional(), model: z.string().max(200).optional() }));
    return c.json(await models().setDecisions(b));
  });
  return api;
}

class BadRequest extends Error {}
