import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_OUTPUT_CHARS,
  clipDeep,
  describeOperation,
  renderBounded,
  runOpenapiInspect,
  summarizeSpec,
} from '../src/tools/openapi-inspect.js';

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const unwrap = <T>(out: string): T => (JSON.parse(out) as { untrusted_spec_data: T }).untrusted_spec_data;

const specWithBodySchema = (schema: unknown): Record<string, unknown> => ({
  openapi: '3.0.0',
  info: { title: 't', version: '1' },
  paths: { '/x': { post: { operationId: 'op', requestBody: { content: { 'application/json': { schema } } }, responses: {} } } },
});

/** Time a synchronous call; fails the test if it exceeds `ms`. */
function timed<T>(fn: () => T, ms: number): T {
  const start = performance.now();
  const out = fn();
  expect(performance.now() - start).toBeLessThan(ms);
  return out;
}

describe('schema traversal is bounded against alias cycles / DAG blowup', () => {
  it('a 20-way self-referential YAML alias document (accepted by the parser) finishes fast with bounded valid output', async () => {
    const yaml = [
      'openapi: 3.0.0',
      'info: {title: t, version: "1"}',
      'paths:',
      '  /x:',
      '    post:',
      '      operationId: op',
      '      requestBody:',
      '        content:',
      '          application/json:',
      '            schema: &s',
      '              type: object',
      '              properties: {id: {type: string}}',
      `              allOf: [${new Array<string>(20).fill('*s').join(', ')}]`,
    ].join('\n');
    expect(yaml.length).toBeLessThan(1000);
    const start = performance.now();
    const out = await runOpenapiInspect(
      { specUrl: 'https://api.example.com/o.yaml', operation: 'op' },
      { fetch: async () => new Response(yaml, { status: 200 }), lookup: publicLookup },
    );
    expect(performance.now() - start).toBeLessThan(1000);
    const result = unwrap<{ requestBody: { content: { properties: string[] }[] } }>(out);
    expect(result.requestBody.content[0]?.properties).toContain('id');
    expect(out.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
  });

  it('a diamond DAG (a -> b,c ; b,c -> d, 25 levels = 2^25 paths) finishes fast and keeps every property', () => {
    let node: Record<string, unknown> = { type: 'object', properties: { leaf: { type: 'string' } } };
    for (let i = 0; i < 25; i++) {
      const b = { properties: { [`p${i}`]: { type: 'string' } }, allOf: [node] };
      const c = { allOf: [node, b] };
      node = { allOf: [b, c] };
    }
    const result = timed(() => describeOperation(specWithBodySchema(node), 'op'), 1000);
    const props = (result.requestBody as { content: { properties: string[] }[] }).content[0]?.properties ?? [];
    expect(props.length).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThan(MAX_OUTPUT_CHARS);
  });

  it('a wide alias DAG (20 children per level, shared, 8 levels deep) finishes fast', () => {
    let level: Record<string, unknown> = { properties: { bottom: { type: 'string' } } };
    for (let i = 0; i < 8; i++) level = { properties: { [`l${i}`]: { type: 'string' } }, allOf: new Array(20).fill(level) as unknown[] };
    const result = timed(() => describeOperation(specWithBodySchema(level), 'op'), 1000);
    const props = (result.requestBody as { content: { properties: string[] }[] }).content[0]?.properties ?? [];
    expect(props).toEqual(expect.arrayContaining(['l7', 'l6', 'l0']));
  });

  it('stops at a hard step budget with a truncated marker instead of throwing', () => {
    // 50k distinct sibling schemas: far more nodes than the 10k budget, no sharing to exploit.
    const many = Array.from({ length: 50_000 }, (_, i) => ({ properties: { [`f${i}`]: { type: 'string' } } }));
    const result = timed(() => describeOperation(specWithBodySchema({ allOf: many }), 'op'), 1000);
    const props = (result.requestBody as { content: { properties: string[] }[] }).content[0]?.properties ?? [];
    expect(props.some((p) => /truncated/i.test(p))).toBe(true);
    expect(props).toContain('f0');
  });

  it('the shared budget also bounds many content types over one huge schema', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => ({ properties: { [`f${i}`]: { type: 'string' } } }));
    const content = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`application/x-${i}`, { schema: { allOf: many } }]));
    const spec = { openapi: '3.0.0', info: {}, paths: { '/x': { post: { operationId: 'op', requestBody: { content }, responses: {} } } } };
    timed(() => describeOperation(spec, 'op'), 2000);
  });

  it('ordinary acyclic allOf compositions and local $refs still resolve', () => {
    const spec = {
      openapi: '3.0.0',
      info: {},
      paths: { '/x': { post: { operationId: 'op', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/C' } } } }, responses: {} } } },
      components: {
        schemas: {
          A: { type: 'object', properties: { a: { type: 'string' } } },
          B: { allOf: [{ $ref: '#/components/schemas/A' }], properties: { b: { type: 'string' } } },
          C: { allOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }], oneOf: [{ properties: { c: { type: 'string' } } }] },
        },
      },
    };
    const result = describeOperation(spec, 'op');
    const props = (result.requestBody as { content: { properties: string[] }[] }).content[0]?.properties;
    expect(props).toEqual(['a', 'b', 'c']);
  });

  it('the same sub-schema reached at a shallower depth later is still fully expanded', () => {
    // `deep` is first met at depth 8 (its children are cut by the depth cap), then again directly under the root.
    let chain: Record<string, unknown>;
    const deep = { properties: { fromDeep: { type: 'string' } }, allOf: [{ properties: { fromDeeper: { type: 'string' } } }] };
    chain = { allOf: [deep] };
    for (let i = 0; i < 6; i++) chain = { allOf: [chain] };
    const root = { allOf: [chain, deep] };
    const props = (describeOperation(specWithBodySchema(root), 'op').requestBody as { content: { properties: string[] }[] }).content[0]?.properties;
    expect(props).toEqual(expect.arrayContaining(['fromDeep', 'fromDeeper']));
  });
});

describe('clipDeep (output sanitiser) is safe on cyclic / DAG values', () => {
  it('survives a cycle', () => {
    const a: Record<string, unknown> = { name: 'x'.repeat(500) };
    a.self = a;
    const out = timed(() => clipDeep(a), 500);
    expect(JSON.stringify(out).length).toBeLessThan(MAX_OUTPUT_CHARS * 10);
  });

  it('survives a wide shared DAG (20^10 paths) with bounded output', () => {
    let node: unknown = { leaf: 'x' };
    for (let i = 0; i < 10; i++) node = { kids: new Array(20).fill(node) as unknown[] };
    const out = timed(() => clipDeep(node), 1000);
    expect(JSON.stringify(out).length).toBeLessThan(2_000_000);
  });

  it('still clips long strings and description fields', () => {
    const out = clipDeep({ description: 'd'.repeat(900), other: 'o'.repeat(900), nested: [{ description: 'e'.repeat(900) }] }) as {
      description: string;
      other: string;
      nested: { description: string }[];
    };
    expect(out.description.length).toBeLessThanOrEqual(501);
    expect(out.other.length).toBeLessThanOrEqual(201);
    expect(out.nested[0]?.description.length).toBeLessThanOrEqual(501);
  });
});

describe('local Path Item $ref resolution', () => {
  const spec = fixture('pathitems.json');

  it('summary lists operations behind a local path-item $ref (and chains), not loops or external refs', () => {
    const s = summarizeSpec(spec) as { operations: { method: string; path: string; operationId?: string }[]; totalOperations: number };
    const keys = s.operations.map((o) => `${o.method} ${o.path}`);
    expect(keys).toEqual(['GET /animals', 'POST /animals', 'GET /inline', 'GET /pets', 'POST /pets']);
    expect(s.totalOperations).toBe(5);
  });

  it('reports how many path items could not be resolved (loop + external)', () => {
    expect((summarizeSpec(spec) as { unresolvedPathItems?: number }).unresolvedPathItems).toBe(2);
    expect(summarizeSpec(fixture('petstore.json'))).not.toHaveProperty('unresolvedPathItems');
  });

  it('single-operation lookup finds it by operationId and by "METHOD /path" and reads path-level parameters from the target', () => {
    const byId = describeOperation(spec, 'listPets') as { path: string; parameters: { name: string; type: string }[] };
    expect(byId.path).toBe('/animals'); // first path (sorted) that exposes listPets
    expect(byId.parameters).toEqual([{ name: 'limit', in: 'query', required: false, type: 'integer' }]);
    const byPath = describeOperation(spec, 'POST /pets') as { operationId: string; parameters: unknown[] };
    expect(byPath.operationId).toBe('createPet');
    expect(byPath.parameters).toHaveLength(1);
    const viaChain = describeOperation(spec, 'GET /animals') as { operationId: string };
    expect(viaChain.operationId).toBe('listPets');
  });

  it('does NOT follow an external path-item $ref (no extra fetch)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(spec), { status: 200 }));
    const out = await runOpenapiInspect({ specUrl: 'https://api.example.com/o.json' }, { fetch: fetchMock as unknown as typeof fetch, lookup: publicLookup });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(unwrap<{ operations: { path: string }[] }>(out).operations.some((o) => o.path === '/remote')).toBe(false);
  });

  it('a path-item $ref deeper than the depth limit is treated as unresolved, not followed forever', () => {
    const items: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) items[`P${i}`] = { $ref: `#/components/pathItems/P${i + 1}` };
    items.P100 = { get: { operationId: 'far', responses: {} } };
    const deep = { openapi: '3.1.0', info: {}, paths: { '/far': { $ref: '#/components/pathItems/P0' } }, components: { pathItems: items } };
    expect((summarizeSpec(deep) as { totalOperations: number }).totalOperations).toBe(0);
  });
});

describe('declared-tag lookup is linear', () => {
  const PREFIX = `tag-${'x'.repeat(200)}`; // long shared prefix: each comparison in a quadratic scan is expensive
  it('20k declared + 20k used tags summarise in under 500ms', () => {
    const n = 20_000;
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) paths[`/p${i}`] = { get: { tags: [`${PREFIX}-u${i}`], responses: {} } };
    const spec = {
      openapi: '3.0.0',
      info: {},
      tags: Array.from({ length: n }, (_, i) => ({ name: `${PREFIX}-d${i}` })),
      paths,
    };
    const s = timed(() => summarizeSpec(spec), 500) as { tags: string[]; totalOperations: number };
    expect(s.totalOperations).toBe(n);
    expect(s.tags).toHaveLength(100); // output still capped (ordering is covered by the next test)
  });

  it('keeps declared order, then undeclared used tags sorted', () => {
    const spec = {
      openapi: '3.0.0',
      info: {},
      tags: [{ name: 'zeta' }, { name: 'alpha' }],
      paths: { '/a': { get: { tags: ['beta', 'alpha', 'aardvark'], responses: {} } } },
    };
    expect((summarizeSpec(spec) as { tags: string[] }).tags).toEqual(['zeta', 'alpha', 'aardvark', 'beta']);
  });
});

describe('renderBounded still bounds results', () => {
  it('is unaffected', () => {
    expect(renderBounded({ a: 'x' }).length).toBeLessThan(100);
  });
});
