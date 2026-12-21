import { McpClient } from '@strands-agents/sdk';
import { APIS_IO_MCP_URL } from './constants.js';

/**
 * Read-only apis.io catalog tools exposed to the agent. Every name was verified against the live
 * `tools/list` of https://apis.io/mcp/discover (see test/smoke/mcp.smoke.test.ts).
 *
 * Deliberately NOT included: `submit_feedback`, `report_correction` (write-ish reports to a human),
 * and any registration/write tool (e.g. `register_agent`), plus the "UNDERSTANDING"-tier tools that
 * are paywalled for anonymous callers (estates, VCs, investors, facets, evidence, ...).
 */
export const ALLOWED_TOOLS: readonly string[] = [
  'apis_io_search',
  'find_apis',
  'get_api',
  'get_api_artifacts',
  'get_openapi',
  'find_similar_apis',
  'find_providers',
  'get_provider',
  'get_provider_apis',
  'get_provider_artifacts',
  'get_provider_onboarding',
  'get_provider_tools',
  'get_provider_schema',
  'find_similar_providers',
  'find_tags',
  'get_tag',
  'find_artifacts',
  'get_playground_apis',
  'get_prices', // free: what paid calls cost (verified live; useful when explaining paywalled results)
];

/** Tools that must never be reachable by the agent (write / report / registration). */
export const FORBIDDEN_TOOLS: readonly string[] = [
  'submit_feedback',
  'report_correction',
  'report_gap',
  'register_agent',
];

/**
 * Builds the MCP client for the apis.io catalog. Uses a server-side-name allowlist, and
 * `continueOnError` so an unreachable server degrades to "no catalog tools" instead of crashing.
 * The caller owns the lifecycle: `await client.disconnect()` when done.
 */
export function createApisIoMcpClient(opts: { url?: string } = {}): McpClient {
  return new McpClient({
    url: opts.url ?? APIS_IO_MCP_URL,
    toolFilters: { allowed: [...ALLOWED_TOOLS], rejected: [...FORBIDDEN_TOOLS] },
    continueOnError: true,
  });
}

export interface CatalogStatus {
  ok: boolean;
  connectionState: string;
  /** How many allowlisted catalog tools the agent actually has. */
  toolCount: number;
  /** Human-readable explanation when `ok` is false. */
  message?: string;
}

/**
 * `continueOnError` makes an unreachable MCP server silent: the client goes to state `failed` and lists no
 * tools, and the agent would run with only `openapi_inspect`. Call this after `agent.initialize()` to notice.
 */
export function assessCatalog(client: { connectionState: string }, toolNames: readonly string[], url?: string): CatalogStatus {
  const allowed = new Set(ALLOWED_TOOLS);
  const toolCount = toolNames.filter((n) => allowed.has(n)).length;
  const connectionState = client.connectionState;
  if (connectionState !== 'failed' && toolCount > 0) return { ok: true, connectionState, toolCount };
  const where = url ? ` (${url})` : '';
  const message =
    connectionState === 'failed'
      ? `The apis.io MCP server${where} is unreachable (connection failed). The agent has NO apis.io catalog tools, so it cannot ground answers in catalog data.`
      : `The apis.io MCP server${where} exposed no apis.io catalog tools (connection state: ${connectionState}). The agent cannot ground answers in catalog data.`;
  return { ok: false, connectionState, toolCount, message };
}
