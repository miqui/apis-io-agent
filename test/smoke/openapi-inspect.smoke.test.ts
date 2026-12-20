import { describe, expect, it } from 'vitest';
import { runOpenapiInspect } from '../../src/tools/openapi-inspect.js';

// Live-network: fetches a real spec hosted by apis.io's artifact CDN (YAML) through the real fetch + DNS path.
const SPEC = 'https://artifacts.apis.io/stripe/openapi/stripe-terminal-api-openapi.yml';

describe('openapi_inspect (live)', () => {
  it('summarises a real YAML spec', async () => {
    const out = await runOpenapiInspect({ specUrl: SPEC });
    expect(out).not.toMatch(/^Error:/);
    const parsed = JSON.parse(out) as { title: string; totalOperations: number; operations: { method: string; path: string; operationId?: string }[] };
    expect(parsed.title).toMatch(/stripe/i);
    expect(parsed.totalOperations).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(12_000);

    const first = parsed.operations[0];
    expect(first).toBeDefined();
    const detail = await runOpenapiInspect({ specUrl: SPEC, operation: `${first!.method} ${first!.path}` });
    expect(detail).not.toMatch(/^Error:/);
    expect(JSON.parse(detail)).toHaveProperty('responses');
  });

  it('refuses private targets without touching the network', async () => {
    expect(await runOpenapiInspect({ specUrl: 'https://169.254.169.254/latest/meta-data' })).toMatch(/^Error:/);
    expect(await runOpenapiInspect({ specUrl: 'http://apis.io/x' })).toMatch(/^Error:.*https/);
  });
});
