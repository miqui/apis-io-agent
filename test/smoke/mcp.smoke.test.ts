import { McpClient } from '@strands-agents/sdk';
import { afterAll, describe, expect, it } from 'vitest';
import { APIS_IO_MCP_URL } from '../../src/constants.js';

// Live-network, keyless: hits the apis.io MCP server (read-only, anonymous tier).
describe('apis.io MCP server (live)', () => {
  const client = new McpClient({ url: APIS_IO_MCP_URL });

  afterAll(async () => {
    await client.disconnect();
  });

  it('connects over Streamable HTTP and lists at least one tool', async () => {
    const tools = await client.listTools();
    expect(client.connectionState).toBe('connected');
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) {
      expect(t.name).toMatch(/\S/);
    }
  });
});
