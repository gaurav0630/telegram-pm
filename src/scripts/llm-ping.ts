// Sanity check that model credentials work: `npm run llm:ping`
// Uses Grok when LLM_PROVIDER=grok, else Claude.
import { grokChat, grokModel } from "../agent/grok.js";
import { anthropic, MODEL, textOf } from "../agent/llm.js";

try { process.loadEnvFile(); } catch { /* optional */ }

if (process.env.LLM_PROVIDER === "grok") {
  const res = await grokChat([{ role: "user", content: "Reply with exactly: pong" }], false);
  const c = res.choices[0];
  console.log(`provider=grok model=${res.model ?? grokModel()} stop=${c?.finish_reason} text=${(c?.message.content ?? "").trim()}`);
} else {
  const res = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 256,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "Reply with exactly: pong" }],
  });
  console.log(`provider=claude model=${res.model} stop=${res.stop_reason} text=${textOf(res).trim()}`);
}
