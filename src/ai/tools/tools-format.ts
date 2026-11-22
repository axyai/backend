/**
 * The tool calls a reply made, stored with it as one line of JSON in a ```tools block after its text, as a grounded answer keeps its search (web/grounding-format.ts): the reader draws them again as ToolCall rows when the chat is opened later, and a later question's prompt leaves the block out (web/grounding-format.ts, storedForModel). Each call keeps its name, who answered it, its arguments, how it ended, and its answer when that is short; a long answer is left out and said to be, since the model already read it and the reader has its summary. Pure.
 */
export const TOOLS_FENCE = 'tools';

/** The longest answer kept with a call, as JSON; longer ones are summarized only. */
export const STORED_OUTPUT_CHARS = 6_000;

export interface StoredToolCall {
  id: string;
  name: string;
  title: string;
  source: string;
  summary: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: string;
  output: unknown;
  /** The answer was longer than STORED_OUTPUT_CHARS and is not kept. */
  output_cut?: boolean;
  duration_ms: number;
  /** A question posed to the learner (learning mode); the card is drawn from `args`, and its answer is the server's (learn/learn.controller.ts). */
  pause?: boolean;
}

/** The block for a reply's calls, or '' when it made none. */
export function toolsBlock(calls: readonly StoredToolCall[]): string {
  if (!calls.length) return '';
  const kept = calls.map((call) => {
    const output = JSON.stringify(call.output ?? null);
    return output.length > STORED_OUTPUT_CHARS
      ? { ...call, output: null, output_cut: true }
      : call;
  });
  // JSON.stringify writes no line breaks, so the record stays on the block's one line however its strings read.
  return `\`\`\`${TOOLS_FENCE}\n${JSON.stringify({ v: 1, calls: kept })}\n\`\`\``;
}

/** A reply's stored text with its calls after it. */
export function withTools(
  content: string,
  calls: readonly StoredToolCall[],
): string {
  const block = toolsBlock(calls);
  if (!block) return content;
  const text = content.trimEnd();
  return text ? `${text}\n\n${block}` : block;
}
