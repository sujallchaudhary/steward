/**
 * Recorded-shape Responses API event streams for the ChatGPT plan route (store: false, stream: true):
 * the event types and fields follow OpenAI's streaming reference; ids, text and numbers are made up.
 */
const usage = (input: number, output: number, cached = 0) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: cached },
  output_tokens: output,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: input + output,
});

const base = (model: string) => ({ id: "resp_test1", object: "response", created_at: 1790032532, model, status: "in_progress", error: null, incomplete_details: null, output: [] as unknown[], usage: null as unknown });

export const sse = (events: Array<Record<string, unknown>>) => events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ sequence_number: i, ...e })}\n\n`).join("");

/** A plain text answer. */
export function textStream(model: string, text: string, u = usage(12, 3, 4)) {
  const msg = { id: "msg_1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
  return sse([
    { type: "response.created", response: base(model) },
    { type: "response.in_progress", response: base(model) },
    { type: "response.output_item.added", output_index: 0, item: { ...msg, status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    ...text.match(/.{1,4}/g)!.map((d) => ({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: d, logprobs: [] })),
    { type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text, logprobs: [] },
    { type: "response.output_item.done", output_index: 0, item: msg },
    { type: "response.completed", response: { ...base(model), status: "completed", output: [msg], usage: u } },
  ]);
}

/** A function call. */
export function toolCallStream(model: string, name: string, args: Record<string, unknown>) {
  const call = { id: "fc_1", type: "function_call", status: "completed", call_id: "call_1", name, arguments: JSON.stringify(args) };
  return sse([
    { type: "response.created", response: base(model) },
    { type: "response.output_item.added", output_index: 0, item: { ...call, status: "in_progress", arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: JSON.stringify(args) },
    { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: JSON.stringify(args) },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.completed", response: { ...base(model), status: "completed", output: [call], usage: usage(40, 9) } },
  ]);
}

/** A failure after the stream opened (e.g. the usage limit). */
export function failedStream(model: string, code: string, message = "limit") {
  return sse([
    { type: "response.created", response: base(model) },
    { type: "response.failed", response: { ...base(model), status: "failed", error: { code, message } } },
  ]);
}

/** A stream cut off before its terminal event. */
export function truncatedStream(model: string) {
  return sse([
    { type: "response.created", response: base(model) },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hel", logprobs: [] },
  ]);
}
