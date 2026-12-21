import { JsonBlock, TextBlock, ToolResultBlock } from '@strands-agents/sdk';
import { describe, expect, it } from 'vitest';
import { MAX_TOOL_RESULT_CHARS, capToolResult } from '../src/result-cap.js';

const result = (content: ToolResultBlock['content'], status: 'success' | 'error' = 'success'): ToolResultBlock =>
  new ToolResultBlock({ toolUseId: 'tu-1', status, content });

const textOf = (r: ToolResultBlock): string =>
  r.content.map((b) => (b instanceof TextBlock ? b.text : b instanceof JsonBlock ? JSON.stringify(b.json) : '')).join('');

describe('capToolResult', () => {
  it('defaults to ~30K characters', () => {
    expect(MAX_TOOL_RESULT_CHARS).toBe(30_000);
  });

  it('returns small results untouched (same object)', () => {
    const r = result([new TextBlock('hello')]);
    expect(capToolResult(r)).toBe(r);
  });

  it('truncates a huge text block and appends a marker naming the dropped chars', () => {
    const capped = capToolResult(result([new TextBlock('x'.repeat(100_000))]), 30_000);
    const text = textOf(capped);
    expect(text.startsWith('x'.repeat(30_000))).toBe(true);
    expect(text).toContain('[truncated 70000 chars; refine your query');
    expect(text.length).toBeLessThan(30_300);
  });

  it('keeps id/status and turns an oversized JSON block into text', () => {
    const big = { rows: Array.from({ length: 5000 }, (_, i) => ({ i, pad: 'p'.repeat(20) })) };
    const total = JSON.stringify(big).length;
    const capped = capToolResult(result([new JsonBlock({ json: big })], 'error'), 1000);
    expect(capped.toolUseId).toBe('tu-1');
    expect(capped.status).toBe('error');
    expect(capped.content[0]).toBeInstanceOf(TextBlock);
    expect(textOf(capped)).toContain(`[truncated ${total - 1000} chars;`);
  });

  it('keeps a JSON block that fits as JSON', () => {
    const r = result([new JsonBlock({ json: { a: 1 } }), new TextBlock('x'.repeat(5000))]);
    const capped = capToolResult(r, 1000);
    expect(capped.content[0]).toBeInstanceOf(JsonBlock);
    expect(textOf(capped)).toContain('[truncated');
  });

  it('applies the budget across several blocks, dropping those past the cap', () => {
    const capped = capToolResult(result([new TextBlock('a'.repeat(600)), new TextBlock('b'.repeat(600)), new TextBlock('Z'.repeat(600))]), 1000);
    const text = textOf(capped);
    expect(text).toContain('a'.repeat(600) + 'b'.repeat(400));
    expect(text).not.toContain('Z');
    expect(text).toContain('[truncated 800 chars;');
  });
});
