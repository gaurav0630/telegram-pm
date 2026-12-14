import Anthropic from "@anthropic-ai/sdk";

// Credentials: ANTHROPIC_API_KEY, or a profile from `ant auth login`.
export const anthropic = new Anthropic();

export const MODEL = process.env.ANTHROPIC_MODEL ?? "claude-opus-5-5";

/** Concatenate the text blocks of a response. */
export function textOf(message: Anthropic.Messages.Message): string {
  return message.content
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}
