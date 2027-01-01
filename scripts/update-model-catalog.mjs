#!/usr/bin/env node
/**
 * Regenerates packages/brain/src/catalog/models.json: the bundled model catalog (ids, names, prices,
 * context windows) for every provider on the Models page.
 *
 * Source: the generated per-provider JSON data shipped in pi-ai (`@earendil-works/pi-ai`, MIT; see
 * THIRD_PARTY_NOTICES.md). The package is fetched with `npm pack` into a fresh temp dir and only its
 * JSON data files are extracted and parsed: nothing is installed and none of its code runs.
 *
 *   node scripts/update-model-catalog.mjs              # pinned version below
 *   node scripts/update-model-catalog.mjs 1.11.0       # another version
 *   node scripts/update-model-catalog.mjs --from <dir> # an already-extracted dist/providers/data dir
 *
 * The output is deterministic (sorted, trimmed): re-running on the same version gives the same file.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED = "1.10.0";
const PACKAGE = "@earendil-works/pi-ai";
const OUT = fileURLToPath(new URL("../packages/brain/src/catalog/models.json", import.meta.url));

/** pi-ai data file → Steward provider id (packages/brain/src/catalog/providers.ts). */
const FILES = {
  anthropic: "anthropic",
  "amazon-bedrock": "bedrock",
  openai: "openai",
  google: "google",
  "google-vertex": "vertex",
  azure: "azure",
  openrouter: "openrouter",
  groq: "groq",
  deepseek: "deepseek",
  mistral: "mistral",
  xai: "xai",
  together: "together",
  fireworks: "fireworks",
  cerebras: "cerebras",
  moonshotai: "moonshot",
  zai: "zai",
  minimax: "minimax",
  nvidia: "nvidia",
  huggingface: "huggingface",
  "vercel-ai-gateway": "vercel",
  "cloudflare-workers-ai": "cloudflare-workers-ai",
  "cloudflare-ai-gateway": "cloudflare-ai-gateway",
  baseten: "baseten",
};

/** APIs that aren't text chat with tools (image generation, decision/classifier models). */
const SKIP_APIS = new Set(["openrouter-images", "typesafe-system-one", "openai-decisions", "cloudflare-workers-ai-system-one"]);
/** Specialist models (same idea as nod's filter): not a general chat model with tools. */
const SPECIALIST =
  /(?:^|[-_/.:])(?:image|images|audio|tts|transcribe|whisper|live|embed(?:ding)?s?|rerank|moderation|safeguard|guard|computer-use|voxtral|deep-research)(?:[-_/.:]|$)/i;

function round(n) {
  return Math.round(n * 1e6) / 1e6;
}

function trim(m) {
  const cost = m.cost ?? {};
  const price =
    typeof cost.input === "number" && typeof cost.output === "number"
      ? {
          input: round(cost.input),
          output: round(cost.output),
          ...(typeof cost.cacheRead === "number" && cost.cacheRead > 0 && { cacheRead: round(cost.cacheRead) }),
          ...(typeof cost.cacheWrite === "number" && cost.cacheWrite > 0 && { cacheWrite: round(cost.cacheWrite) }),
        }
      : null;
  const input = (Array.isArray(m.input) ? m.input : ["text"]).filter((x) => x === "text" || x === "image").sort((a, b) => (a === "text" ? -1 : b === "text" ? 1 : 0));
  return {
    id: String(m.id),
    name: String(m.name ?? m.id),
    input: input.length ? input : ["text"],
    reasoning: Boolean(m.reasoning),
    contextWindow: typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : null,
    maxOutput: typeof m.maxTokens === "number" && m.maxTokens > 0 ? m.maxTokens : null,
    price,
  };
}

function keep(provider, m, api) {
  if (SKIP_APIS.has(api)) return false;
  if (m.type && m.type !== "chat") return false;
  if (!Array.isArray(m.input) || !m.input.includes("text")) return false;
  if (SPECIALIST.test(String(m.id))) return false;
  // Batch-API variants (OpenRouter ":batch", Vercel "-batch") aren't for interactive chat.
  if (/[:-]batch$/.test(String(m.id))) return false;
  return true;
}

/**
 * Bedrock cross-region inference profiles: "global." / "us." / "eu." … in front of the base model id.
 * Kept as separate entries (their ids and prices differ) but sorted next to their base model.
 */
const BEDROCK_PREFIX = /^(?:global|us-gov|us|eu|apac|au|jp|in|ca)\./;
function bedrockOrder(a, b) {
  const base = (id) => id.replace(BEDROCK_PREFIX, "");
  const prefix = (id) => BEDROCK_PREFIX.exec(id)?.[0] ?? "";
  return base(a.id).localeCompare(base(b.id)) || prefix(a.id).localeCompare(prefix(b.id));
}

/** Cloudflare AI Gateway: Steward calls the OpenAI-compatible /compat endpoint, which takes "<provider>/<model>". */
function gatewayId(api, id) {
  if (id.includes("/")) return id;
  if (api === "anthropic-messages") return `anthropic/${id}`;
  if (api === "openai-responses" || api === "openai-completions") return `openai/${id}`;
  return id;
}

/** One model per line: small diffs when prices change. */
function serialize(catalog) {
  const lines = ["{", `  "source": ${JSON.stringify(catalog.source)},`, `  "license": ${JSON.stringify(catalog.license)},`, `  "providers": {`];
  const entries = Object.entries(catalog.providers);
  entries.forEach(([p, models], i) => {
    lines.push(`    ${JSON.stringify(p)}: [`);
    models.forEach((m, j) => lines.push(`      ${JSON.stringify(m)}${j < models.length - 1 ? "," : ""}`));
    lines.push(`    ]${i < entries.length - 1 ? "," : ""}`);
  });
  lines.push("  }", "}");
  return `${lines.join("\n")}\n`;
}

function build(dataDir, source) {
  const providers = {};
  for (const [file, provider] of Object.entries(FILES)) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(join(dataDir, `${file}.json`), "utf8"));
    } catch (err) {
      throw new Error(`missing or unreadable ${file}.json in ${dataDir}: ${err.message}`);
    }
    const byId = new Map();
    for (const [api, models] of Object.entries(raw)) {
      for (const m of Object.values(models)) {
        if (!m || typeof m !== "object" || !keep(provider, m, api)) continue;
        const t = trim(provider === "cloudflare-ai-gateway" ? { ...m, id: gatewayId(api, String(m.id)) } : m);
        if (!byId.has(t.id)) byId.set(t.id, t);
      }
    }
    providers[provider] = [...byId.values()].sort(provider === "bedrock" ? bedrockOrder : (a, b) => a.id.localeCompare(b.id));
  }
  const sorted = Object.fromEntries(Object.entries(providers).sort(([a], [b]) => a.localeCompare(b)));
  return { source, license: "MIT (pi-ai); see THIRD_PARTY_NOTICES.md", providers: sorted };
}

function fromNpm(version) {
  const work = mkdtempSync(join(tmpdir(), "steward-catalog-"));
  try {
    // --ignore-scripts: download the tarball only; nothing from the package runs.
    const out = execFileSync("npm", ["pack", `${PACKAGE}@${version}`, "--ignore-scripts", "--json", "--pack-destination", work], { cwd: work, encoding: "utf8" });
    const [{ filename }] = JSON.parse(out);
    const extract = join(work, "x");
    execFileSync("mkdir", ["-p", extract]);
    // Only the data files leave the tarball.
    execFileSync("tar", ["-xzf", join(work, filename), "-C", extract, "package/dist/providers/data"]);
    const dataDir = join(extract, "package/dist/providers/data");
    if (!readdirSync(dataDir).some((f) => f.endsWith(".json"))) throw new Error("no data files in the package");
    return build(dataDir, `${PACKAGE}@${version}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const fromIdx = args.indexOf("--from");
const catalog = fromIdx >= 0 ? build(args[fromIdx + 1], `${PACKAGE}@${args[fromIdx + 2] ?? "local"}`) : fromNpm(args[0] ?? PINNED);
writeFileSync(OUT, serialize(catalog));
const counts = Object.entries(catalog.providers).map(([p, ms]) => `${p}:${ms.length}`).join(" ");
console.log(`wrote ${OUT} from ${catalog.source}\n${counts}`);
