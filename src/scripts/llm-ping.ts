// Sanity check that Claude credentials work: `npm run llm:ping`
import { anthropic, MODEL, textOf } from "../agent/llm.js";

try { process.loadEnvFile(); } catch { /* optional */ }

const res = await anthropic.messages.create({
  model: MODEL,
  max_tokens: 256,
  output_config: { effort: "low" },
  messages: [{ role: "user", content: "Reply with exactly: pong" }],
});
console.log(`model=${res.model} stop=${res.stop_reason} text=${textOf(res).trim()}`);
