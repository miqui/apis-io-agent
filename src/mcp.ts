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
