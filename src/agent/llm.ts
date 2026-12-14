import Anthropic from "@anthropic-ai/sdk";

// Credentials: ANTHROPIC_API_KEY, or a profile from `ant auth login`.
// The SDK retries transient failures (429/5xx/connection) twice on its own.
export const anthropic = new Anthropic({ timeout: 60_000 });

export const MODEL = process.env.ANTHROPIC_MODEL ?? "claude-opus-5-5";

/** Concatenate the text blocks of a response (regular or beta). */
export function textOf(message: { content: ReadonlyArray<{ type: string }> }): string {
  return message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
}
