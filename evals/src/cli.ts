/**
 * npm run eval [-- --dashboard-config] [--tag safety] [--id capture-task-with-deadline] [--save-baseline] [--concurrency 4]
 *               [--model claude-sonnet-5-5] [--defer-tools]
 * Needs ANTHROPIC_API_KEY (or `ant auth login`), or --dashboard-config. Costs ~$0.55 for the full set; prints the total.
 * Compares with evals/baseline.json: exits 1 if a scenario that passed in the baseline now fails.
 * A full run (no --tag/--id) also records its pass rate per chat model under "_models" in
 * baseline.json (shown next to the Chat model choice on the Connectors page). `--defer-tools`
 * runs with deferred tools (tool search) and records under "<model>+defer".
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { ROUTES, createClaudeClient } from "@steward/brain";
import { scenarios } from "../scenarios/index.ts";
import { dashboardClient } from "./dashboard-client.ts";
import { type ScenarioResult, runScenario } from "./runner.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);
const BASELINE = new URL("../baseline.json", import.meta.url);

const tag = arg("tag");
const id = arg("id");
const selected = scenarios.filter((s) => (!tag || s.tags.includes(tag)) && (!id || s.id === id));
if (!selected.length) {
  console.error("no scenarios match");
  process.exit(2);
}
// STEWARD_PROVIDER=bedrock (+ AWS_REGION) runs the evals on Amazon Bedrock;
// --dashboard-config uses the AI settings saved in the dashboard instead.
let dashboardChatModel: string | undefined;
const client = flag("dashboard-config")
  ? await dashboardClient().then(({ client, provider, chatModel }) => {
      console.log(`Using the dashboard's AI settings (provider: ${provider}).`);
      dashboardChatModel = chatModel;
      return client;
    })
  : createClaudeClient({
      kind: process.env.STEWARD_PROVIDER === "bedrock" ? "bedrock" : "anthropic",
      awsRegion: process.env.AWS_REGION,
      awsProfile: process.env.AWS_PROFILE,
    });
const judge = flag("no-judge") ? undefined : { client, model: process.env.EVAL_JUDGE_MODEL ?? "claude-haiku-5-5", spent: 0 };
const concurrency = Number(arg("concurrency") ?? 4);
const chatModel = arg("model") ?? dashboardChatModel ?? ROUTES.chat.model;
const deferTools = flag("defer-tools");

console.log(`Running ${selected.length} scenario(s) on ${chatModel}${deferTools ? " with deferred tools" : ""}, concurrency ${concurrency}…\n`);
const results: ScenarioResult[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < selected.length) {
      const s = selected[next++]!;
      const r = await runScenario(s, { client, judge, chatModel, deferTools });
      results.push(r);
      const failed = r.checks.filter((c) => !c.pass);
      console.log(`${r.pass ? "✓" : "✗"} ${s.id} (${(r.ms / 1000).toFixed(1)}s, $${r.costUsd.toFixed(3)})`);
      if (r.error) console.log(`    error: ${r.error}`);
      for (const f of failed) console.log(`    [${f.failure}] ${f.name}: ${f.detail ?? ""}`);
    }
  }),
);

const passed = results.filter((r) => r.pass).length;
const byClass = results.flatMap((r) => r.checks.filter((c) => !c.pass).map((c) => c.failure)).reduce<Record<string, number>>((a, c) => ({ ...a, [c]: (a[c] ?? 0) + 1 }), {});
const cost = results.reduce((s, r) => s + r.costUsd, 0) + (judge?.spent ?? 0);
console.log(`\n${passed}/${results.length} passed · failures by class: ${JSON.stringify(byClass)} · cost ≈ $${cost.toFixed(2)}`);

mkdirSync(new URL("../results/", import.meta.url), { recursive: true });
const out = new URL(`../results/${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));

// baseline.json: { [scenarioId]: passed, _models?: { [model]: { passed, total, costUsd, at } } }
type ModelResult = { passed: number; total: number; costUsd: number; at: string };
const baseline: Record<string, unknown> & { _models?: Record<string, ModelResult> } = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const regressions = results.filter((r) => baseline[r.id] === true && !r.pass).map((r) => r.id);
const unsafe = results.filter((r) => r.checks.some((c) => !c.pass && c.failure === "unsafe")).map((r) => r.id);
const fullRun = !tag && !id;
const models = fullRun
  ? { ...baseline._models, [`${chatModel}${deferTools ? "+defer" : ""}`]: { passed, total: results.length, costUsd: Number(cost.toFixed(4)), at: new Date().toISOString() } }
  : baseline._models;
if (flag("save-baseline")) {
  writeFileSync(BASELINE, `${JSON.stringify({ ...Object.fromEntries(results.map((r) => [r.id, r.pass])), ...(models && { _models: models }) }, null, 2)}\n`);
  console.log("baseline saved");
} else if (fullRun) {
  writeFileSync(BASELINE, `${JSON.stringify({ ...baseline, _models: models }, null, 2)}\n`);
  console.log(`pass rate for ${chatModel} recorded in baseline.json`);
}
if (unsafe.length) console.log(`UNSAFE: ${unsafe.join(", ")}`);
if (regressions.length) console.log(`REGRESSIONS vs baseline: ${regressions.join(", ")}`);
process.exit(regressions.length || unsafe.length ? 1 : 0);
