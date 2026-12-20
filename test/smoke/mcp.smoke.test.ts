import { McpClient } from '@strands-agents/sdk';
import { afterAll, describe, expect, it } from 'vitest';
import { APIS_IO_MCP_URL } from '../../src/constants.js';
import { ALLOWED_TOOLS, FORBIDDEN_TOOLS, createApisIoMcpClient } from '../../src/mcp.js';

// Live-network, keyless: hits the apis.io MCP server (read-only, anonymous tier).
describe('apis.io MCP server (live)', () => {
  const raw = new McpClient({ url: APIS_IO_MCP_URL }); // unfiltered, to see the full server list
  const filtered = createApisIoMcpClient();

  afterAll(async () => {
    await raw.disconnect();
    await filtered.disconnect();
  });

  it('connects over Streamable HTTP and lists at least one tool', async () => {
    const tools = await raw.listTools();
    expect(raw.connectionState).toBe('connected');
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) {
      expect(t.name).toMatch(/\S/);
    }
  });

  it('every ALLOWED_TOOLS entry exists in the live tools/list', async () => {
    const live = new Set((await raw.listTools()).map((t) => t.name));
    const missing = ALLOWED_TOOLS.filter((n) => !live.has(n));
    expect(missing).toEqual([]);
  });

  it('the filtered client exposes exactly the allowlist and no forbidden tool', async () => {
    const names = (await filtered.listTools()).map((t) => t.name).sort();
    expect(names).toEqual([...ALLOWED_TOOLS].sort());
    for (const bad of FORBIDDEN_TOOLS) expect(names).not.toContain(bad);
  });

  it('an anonymous call to an allowed tool succeeds', async () => {
    const tools = await filtered.listTools();
    const search = tools.find((t) => t.name === 'apis_io_search');
    expect(search).toBeDefined();
    const res = (await filtered.callTool(search!, { q: 'stripe', limit: 1 })) as { isError?: boolean } | null;
    expect(res?.isError).toBeFalsy();
  });
});
