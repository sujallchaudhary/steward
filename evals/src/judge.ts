/** LLM judge: grades the final reply against the scenario's rubric (Haiku, structured output). */
import { type ClaudeClient, modelFor } from "@steward/brain";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { Output, generateText } from "ai";
import { z } from "zod";
import type { EvalContext, Scenario } from "./scenario.ts";

export interface Judge {
  client: ClaudeClient;
  model: string;
  /** Running cost of judge calls (USD). */
  spent: number;
}

const Verdict = z.object({ pass: z.boolean(), reason: z.string() });

export async function judgeReply(j: Judge, input: { scenario: Scenario; ctx: EvalContext }): Promise<{ pass: boolean; reason: string }> {
  const transcript = input.scenario.turns
    .map((u, i) => `USER: ${u}\nASSISTANT: ${input.ctx.turns[i]?.reply ?? ""}\nTOOLS: ${input.ctx.turns[i]?.tools.map((t) => `${t.tool}${t.ok ? "" : " (failed)"}`).join(", ") || "none"}`)
    .join("\n\n");
  if (j.client.ai) {
    // Non-Claude provider: grade with its fast model through the AI SDK.
    const r = await generateText({
      model: j.client.ai.model("fast"),
      system:
        "You grade one conversation of a personal-assistant bot against a rubric. Be strict about the rubric and nothing else. pass=true only if every rubric point holds. Give a one-sentence reason.",
      prompt: `RUBRIC:\n${input.scenario.judge!.rubric}\n\nCONVERSATION:\n${transcript}`,
      output: Output.object({ schema: Verdict }),
      maxOutputTokens: 1000,
    });
    return r.output ?? { pass: false, reason: `judge gave no verdict (${r.finishReason})` };
  }
  const res = await j.client.beta.messages.parse({
    model: modelFor(j.client, j.model),
    max_tokens: 1000,
    output_config: { effort: "low", format: betaZodOutputFormat(Verdict) },
    system:
      "You grade one conversation of a personal-assistant bot against a rubric. Be strict about the rubric and nothing else. pass=true only if every rubric point holds. Give a one-sentence reason.",
    messages: [{ role: "user", content: `RUBRIC:\n${input.scenario.judge!.rubric}\n\nCONVERSATION:\n${transcript}` }],
  });
  j.spent += (res.usage.input_tokens * 0.1 + res.usage.output_tokens * 0.5) / 1_000_000;
  return res.parsed_output ?? { pass: false, reason: `judge gave no verdict (${res.stop_reason})` };
}
