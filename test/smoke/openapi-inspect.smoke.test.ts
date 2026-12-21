import { describe, expect, it } from 'vitest';
import { runOpenapiInspect } from '../../src/tools/openapi-inspect.js';

// Live-network: fetches real specs through the real undici fetch + guarded dispatcher + DNS path.
const SPEC = 'https://artifacts.apis.io/stripe/openapi/stripe-terminal-api-openapi.yml';
// github.com answers 302 -> raw.githubusercontent.com, exercising manual redirect handling with the dispatcher.
const REDIRECTING_SPEC = 'https://github.com/OAI/learn.openapis.org/raw/main/examples/v3.0/petstore.yaml';

type Digest = { title: string; totalOperations: number; operations: { method: string; path: string; operationId?: string }[] };
const unwrap = <T>(out: string): T => (JSON.parse(out) as { untrusted_spec_data: T }).untrusted_spec_data;

describe('openapi_inspect (live)', () => {
  it('summarises a real YAML spec', async () => {
    const out = await runOpenapiInspect({ specUrl: SPEC });
    expect(out).not.toMatch(/^Error:/);
    const parsed = unwrap<Digest>(out);
    expect(parsed.title).toMatch(/stripe/i);
    expect(parsed.totalOperations).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(12_000);

    const first = parsed.operations[0];
    expect(first).toBeDefined();
    const detail = await runOpenapiInspect({ specUrl: SPEC, operation: `${first!.method} ${first!.path}` });
    expect(detail).not.toMatch(/^Error:/);
    expect(unwrap<object>(detail)).toHaveProperty('responses');
  });

  it('follows a real cross-host redirect (manual redirect mode + guarded dispatcher)', async () => {
    const out = await runOpenapiInspect({ specUrl: REDIRECTING_SPEC });
    expect(out).not.toMatch(/^Error:/);
    expect(unwrap<Digest>(out).totalOperations).toBeGreaterThan(0);
  });

  it('refuses private targets without touching the network', async () => {
    expect(await runOpenapiInspect({ specUrl: 'https://169.254.169.254/latest/meta-data' })).toMatch(/^Error:/);
    expect(await runOpenapiInspect({ specUrl: 'http://apis.io/x' })).toMatch(/^Error:.*https/);
    expect(await runOpenapiInspect({ specUrl: 'https://apis.io:8443/x' })).toMatch(/^Error:.*port/i);
  });
});
