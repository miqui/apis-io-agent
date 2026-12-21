import { describe, expect, it } from 'vitest';
import { APIS_IO_MCP_URL } from '../src/constants.js';
import { ALLOWED_TOOLS, FORBIDDEN_TOOLS, assessCatalog, createApisIoMcpClient } from '../src/mcp.js';

// The SDK keeps its config in private fields; read them via a cast (no network involved).
interface McpInternals {
  _urlConfig?: { url?: string | URL };
  _toolFilters?: { allowed?: unknown[]; rejected?: unknown[] };
}
const internals = (c: object): McpInternals => c as McpInternals;

describe('ALLOWED_TOOLS', () => {
  it('is non-empty with no duplicates and only snake_case names', () => {
    expect(ALLOWED_TOOLS.length).toBeGreaterThan(0);
    expect(new Set(ALLOWED_TOOLS).size).toBe(ALLOWED_TOOLS.length);
    for (const name of ALLOWED_TOOLS) expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it('contains none of the write/report/register tools', () => {
    for (const bad of ['submit_feedback', 'report_correction', 'report_gap', 'register_agent']) {
      expect(ALLOWED_TOOLS).not.toContain(bad);
    }
    for (const bad of FORBIDDEN_TOOLS) expect(ALLOWED_TOOLS).not.toContain(bad);
  });

  it('contains no name that looks like a write verb', () => {
    for (const name of ALLOWED_TOOLS) {
      expect(name).not.toMatch(/^(submit|report|register|create|update|delete|post|put|patch)_/);
    }
  });

  it('includes the core entry points', () => {
    expect(ALLOWED_TOOLS).toEqual(expect.arrayContaining(['apis_io_search', 'get_api', 'get_openapi', 'get_provider']));
  });

  it('includes the free, read-only get_prices (verified live)', () => {
    expect(ALLOWED_TOOLS).toContain('get_prices');
  });
});

describe('assessCatalog (I3)', () => {
  it('is ok when connected and at least one allowlisted tool is registered', () => {
    const s = assessCatalog({ connectionState: 'connected' }, ['openapi_inspect', 'apis_io_search', 'get_api']);
    expect(s).toMatchObject({ ok: true, toolCount: 2, connectionState: 'connected' });
    expect(s.message).toBeUndefined();
  });

  it('is not ok when the client connection failed (continueOnError swallowed it)', () => {
    const s = assessCatalog({ connectionState: 'failed' }, ['openapi_inspect'], 'https://apis.io/mcp/discover');
    expect(s.ok).toBe(false);
    expect(s.message).toMatch(/unreachable|failed/i);
    expect(s.message).toContain('https://apis.io/mcp/discover');
  });

  it('is not ok when no allowlisted catalog tool was listed, even if "connected"', () => {
    const s = assessCatalog({ connectionState: 'connected' }, ['openapi_inspect', 'some_other_tool']);
    expect(s).toMatchObject({ ok: false, toolCount: 0 });
    expect(s.message).toMatch(/no apis\.io catalog tools/i);
  });
});

describe('createApisIoMcpClient', () => {
  it('defaults to the apis.io URL with allowlist filters and continueOnError', () => {
    const client = createApisIoMcpClient();
    expect(internals(client)._urlConfig?.url).toBe(APIS_IO_MCP_URL);
    expect(internals(client)._toolFilters?.allowed).toEqual([...ALLOWED_TOOLS]);
    expect(internals(client)._toolFilters?.rejected).toEqual(expect.arrayContaining([...FORBIDDEN_TOOLS]));
    expect(client.continueOnError).toBe(true);
    expect(client.connectionState).toBe('disconnected'); // lazy: nothing connected yet
  });

  it('honours a custom url', () => {
    const client = createApisIoMcpClient({ url: 'https://example.test/mcp' });
    expect(internals(client)._urlConfig?.url).toBe('https://example.test/mcp');
  });
});
