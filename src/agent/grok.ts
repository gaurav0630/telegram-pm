// Alternative model provider: xAI Grok, through its OpenAI-compatible
// Chat Completions API. Same tools, same prompt, same executor as the Claude
// path; only the wire format differs. Enabled with LLM_PROVIDER=grok.
//   XAI_API_KEY=...   GROK_MODEL=grok-4 (any model id from console.x.ai)

import { log } from "../log.js";
import { executeTool, TOOLS, type ToolContext } from "./tools.js";

// Read per call, so values from .env are seen whatever the import order.
const baseUrl = () => process.env.XAI_BASE_URL ?? "https://api.x.ai/v1";
export const grokModel = () => process.env.GROK_MODEL ?? "grok-4";

type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatResponse {
  model?: string;
  choices: { finish_reason: string; message: { content: string | null; tool_calls?: ToolCall[] } }[];
}

const GROK_TOOLS = TOOLS.map((t) => ({
  type: "function" as const,
  function: { name: t.name, description: t.description ?? "", parameters: t.input_schema },
}));

/** One Chat Completions call, with a couple of retries on 429/5xx. */
export async function grokChat(messages: ChatMessage[], withTools = true): Promise<ChatResponse> {
  const key = process.env.XAI_API_KEY;
  if (!key) throw new Error("XAI_API_KEY is not set");
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    try {
      const res = await fetch(`${baseUrl()}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: grokModel(),
          messages,
          max_tokens: 2000,
          ...(withTools ? { tools: GROK_TOOLS, tool_choice: "auto" } : {}),
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return (await res.json()) as ChatResponse;
      const body = await res.text();
      lastErr = new Error(`Grok API ${res.status}: ${body.slice(0, 300)}`);
      if (res.status !== 429 && res.status < 500) break; // bad key / bad model: retrying won't help
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/** The tool loop for Grok. Mirrors runAgent's Claude loop. Throws if Grok is unreachable. */
export async function runGrokLoop(
  system: string,
  userContent: string,
  toolCtx: ToolContext,
  maxSteps: number,
): Promise<{ reply: string; mutated: boolean; steps: number; toolCalls: number }> {
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: userContent },
  ];
  let mutated = false;
  let toolCalls = 0;
  let lastText = "";
  for (let step = 1; step <= maxSteps; step++) {
    const response = await grokChat(messages);
    const choice = response.choices[0];
    if (!choice) throw new Error("Grok returned no choices");
    const msg = choice.message;
    lastText = (msg.content ?? "").trim() || lastText;
    if (!msg.tool_calls?.length) {
      return { reply: lastText || (mutated ? "Done." : "Noted."), mutated, steps: step, toolCalls };
    }
    messages.push({ role: "assistant", content: msg.content, tool_calls: msg.tool_calls });
    for (const call of msg.tool_calls) {
      toolCalls++;
      let input: unknown;
      try {
        input = JSON.parse(call.function.arguments || "{}");
      } catch {
        input = {};
      }
      const out = executeTool(call.function.name, input, toolCtx);
      mutated ||= out.mutated;
      log.info("agent tool", { provider: "grok", tool: call.function.name, input, ok: !out.isError, result: out.text });
      messages.push({ role: "tool", tool_call_id: call.id, content: (out.isError ? "ERROR: " : "") + out.text });
    }
  }
  log.warn("agent hit step limit", { chatId: toolCtx.chatId, provider: "grok" });
  return { reply: lastText || "I made some changes but couldn't finish; check /tasks.", mutated, steps: maxSteps, toolCalls };
}
