import { JsonBlock, TextBlock, type ToolResultBlock, type ToolResultContent } from '@strands-agents/sdk';

/**
 * apis.io MCP results can be 50-500K characters (e.g. `get_provider` for a large provider is ~168K), and with
 * Chat Completions the whole conversation is re-sent every turn. Cap each tool result before it enters history.
 */
export const MAX_TOOL_RESULT_CHARS = 30_000;

const marker = (omitted: number): string =>
  `[truncated ${omitted} chars; refine your query (narrower filters, smaller limit, or fields=[...])]`;

/**
 * Returns `result` unchanged if its text/JSON content fits in `max` characters; otherwise a copy whose
 * text/JSON blocks are cut to `max` characters in total (oversized JSON becomes text), plus a trailing marker
 * saying how many characters were dropped. Non-text blocks (images, ...) are kept as they are.
 */
export function capToolResult(result: ToolResultBlock, max = MAX_TOOL_RESULT_CHARS): ToolResultBlock {
  const size = (b: ToolResultContent): number => (b instanceof TextBlock ? b.text.length : b instanceof JsonBlock ? JSON.stringify(b.json).length : 0);
  const total = result.content.reduce((n, b) => n + size(b), 0);
  if (total <= max) return result;

  let remaining = max;
  let omitted = 0;
  const content: ToolResultContent[] = [];
  for (const block of result.content) {
    const isText = block instanceof TextBlock;
    if (!isText && !(block instanceof JsonBlock)) {
      content.push(block);
      continue;
    }
    const text = isText ? block.text : JSON.stringify(block.json);
    if (text.length <= remaining) {
      content.push(block);
      remaining -= text.length;
    } else {
      if (remaining > 0) content.push(new TextBlock(text.slice(0, remaining)));
      omitted += text.length - remaining;
      remaining = 0;
    }
  }
  content.push(new TextBlock(marker(omitted)));
  return result.with({ content });
}
