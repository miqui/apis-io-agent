import { describe, expect, it } from 'vitest';
import { APIS_IO_MCP_URL, DEFAULT_MODEL_ID, OPENROUTER_BASE_URL } from '../src/constants.js';

describe('constants', () => {
  it('points at the apis.io Streamable-HTTP MCP endpoint over https', () => {
    const url = new URL(APIS_IO_MCP_URL);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('apis.io');
    expect(url.pathname).toBe('/mcp/discover');
  });

  it('points at the OpenRouter OpenAI-compatible base URL', () => {
    expect(OPENROUTER_BASE_URL).toBe('https://openrouter.ai/api/v1');
  });

  it('defaults to an OpenRouter-style provider/model id', () => {
    expect(DEFAULT_MODEL_ID).toBe('anthropic/claude-sonnet-5.5');
    expect(DEFAULT_MODEL_ID).toMatch(/^[\w.-]+\/[\w.-]+$/);
  });
});
