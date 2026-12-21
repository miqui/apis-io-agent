import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  assertSafeSpecUrl,
  describeOperation,
  fetchSpec,
  openapiInspect,
  runOpenapiInspect,
  summarizeSpec,
} from '../src/tools/openapi-inspect.js';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): Record<string, unknown> => JSON.parse(fixture(name)) as Record<string, unknown>;

const unwrap = <T>(out: string): T => (JSON.parse(out) as { untrusted_spec_data: T }).untrusted_spec_data;

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '10.1.2.3', family: 4 }];

type FetchFn = typeof fetch;
const textResponse = (body: string, init: ResponseInit = {}): Response => new Response(body, { status: 200, ...init });
const fetchReturning =
  (body: string, init?: ResponseInit): FetchFn =>
  async () =>
    textResponse(body, init);

describe('assertSafeSpecUrl', () => {
  const rejects = async (url: string, re: RegExp, lookup = publicLookup) => {
    await expect(assertSafeSpecUrl(url, { lookup })).rejects.toThrow(re);
  };

  it('accepts a public https URL', async () => {
    const u = await assertSafeSpecUrl('https://api.example.com/openapi.json', { lookup: publicLookup });
    expect(u.hostname).toBe('api.example.com');
  });

  it('rejects http', () => rejects('http://api.example.com/openapi.json', /https/i));
  it('rejects non-http schemes', () => rejects('file:///etc/passwd', /https/i));
  it('rejects garbage', () => rejects('not a url', /invalid url/i));
  it('rejects localhost', () => rejects('https://localhost/x.json', /localhost|private|loopback/i));
  it('rejects *.localhost', () => rejects('https://foo.localhost/x.json', /localhost|private|loopback/i));
  it('rejects 127.0.0.1', () => rejects('https://127.0.0.1/x.json', /private|loopback/i));
  it('rejects decimal/hex IPv4 forms of loopback', async () => {
    await rejects('https://2130706433/x.json', /private|loopback/i);
    await rejects('https://0x7f.1/x.json', /private|loopback/i);
  });
  it('rejects 10.x', () => rejects('https://10.0.0.5/x.json', /private/i));
  it('rejects 172.16/12 and 192.168/16', async () => {
    await rejects('https://172.20.1.1/x.json', /private/i);
    await rejects('https://192.168.1.1/x.json', /private/i);
  });
  it('rejects link-local / cloud metadata 169.254.169.254', () => rejects('https://169.254.169.254/latest/meta-data', /private|link-local/i));
  it('rejects 0.0.0.0', () => rejects('https://0.0.0.0/x.json', /private|loopback|unspecified/i));
  it('rejects IPv6 loopback [::1]', () => rejects('https://[::1]/x.json', /private|loopback/i));
  it('rejects IPv6 link-local, ULA and v4-mapped private', async () => {
    await rejects('https://[fe80::1]/x.json', /private|link-local/i);
    await rejects('https://[fd00::1]/x.json', /private/i);
    await rejects('https://[::ffff:127.0.0.1]/x.json', /private|loopback/i);
    await rejects('https://[::ffff:10.0.0.1]/x.json', /private/i);
  });
  it('rejects credentials in the URL', async () => {
    await rejects('https://user:pass@api.example.com/x.json', /credentials/i);
    await rejects('https://user@api.example.com/x.json', /credentials/i);
  });
  it('rejects hostnames that resolve to private addresses', () =>
    rejects('https://internal.example.com/x.json', /resolves to a private/i, privateLookup));
  it('rejects when ANY resolved address is private', () =>
    rejects('https://mixed.example.com/x.json', /resolves to a private/i, async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '::1', family: 6 },
    ]));
  it('rejects when DNS fails', () =>
    rejects('https://nxdomain.example.com/x.json', /could not resolve/i, async () => {
      throw new Error('ENOTFOUND');
    }));
  it('accepts public IPv4/IPv6 literals without DNS', async () => {
    const lookup = vi.fn(publicLookup);
    await assertSafeSpecUrl('https://93.184.216.34/x.json', { lookup });
    await assertSafeSpecUrl('https://[2606:2800:220:1:248:1893:25c8:1946]/x.json', { lookup });
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('fetchSpec', () => {
  const deps = (fetchImpl: FetchFn) => ({ fetch: fetchImpl, lookup: publicLookup });

  it('parses JSON', async () => {
    const spec = await fetchSpec('https://api.example.com/o.json', deps(fetchReturning(fixture('petstore.json'))));
    expect((spec as { info: { title: string } }).info.title).toBe('Petstore');
  });

  it('parses YAML', async () => {
    const spec = await fetchSpec('https://api.example.com/o.yaml', deps(fetchReturning(fixture('tasks.yaml'))));
    expect((spec as { info: { title: string } }).info.title).toBe('Tasks API');
  });

  it('gives a clear error for bad JSON', async () => {
    await expect(fetchSpec('https://api.example.com/o.json', deps(fetchReturning('{"openapi": "3.0.0", ')))).rejects.toThrow(/invalid json/i);
  });

  it('rejects non-OpenAPI documents', async () => {
    await expect(fetchSpec('https://api.example.com/o.json', deps(fetchReturning('{"hello":"world"}')))).rejects.toThrow(/not an openapi/i);
  });

  it('rejects HTTP error statuses', async () => {
    await expect(fetchSpec('https://api.example.com/o.json', deps(fetchReturning('nope', { status: 404 })))).rejects.toThrow(/404/);
  });

  it('rejects an oversize content-length without reading the body', async () => {
    const f = fetchReturning('{}', { headers: { 'content-length': String(5 * 1024 * 1024) } });
    await expect(fetchSpec('https://api.example.com/o.json', deps(f))).rejects.toThrow(/2 ?MB|too large|exceed/i);
  });

  it('enforces the 2MB cap while streaming (no content-length) and stops reading', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 50) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const f: FetchFn = async () => new Response(stream, { status: 200 });
    await expect(fetchSpec('https://api.example.com/o.json', deps(f))).rejects.toThrow(/2 ?MB|too large|exceed/i);
    expect(pulled).toBeLessThan(10);
  });

  it('times out', async () => {
    const f: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
      });
    await expect(fetchSpec('https://api.example.com/o.json', { ...deps(f), timeoutMs: 30 })).rejects.toThrow(/timed out|timeout/i);
  });

  it('follows safe redirects, re-validating every hop', async () => {
    const calls: string[] = [];
    const f: FetchFn = async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/a')) return new Response(null, { status: 302, headers: { location: '/b' } });
      return textResponse(fixture('petstore.json'));
    };
    const spec = await fetchSpec('https://api.example.com/a', deps(f));
    expect(calls).toEqual(['https://api.example.com/a', 'https://api.example.com/b']);
    expect((spec as { openapi: string }).openapi).toBe('3.0.3');
  });

  it('refuses a redirect to a private/loopback/http target', async () => {
    for (const location of ['https://127.0.0.1/x', 'http://api.example.com/x', 'https://169.254.169.254/latest']) {
      const f: FetchFn = async () => new Response(null, { status: 301, headers: { location } });
      await expect(fetchSpec('https://api.example.com/a', deps(f))).rejects.toThrow(/https|private|link-local|loopback/i);
    }
  });

  it('refuses a redirect whose hostname resolves privately', async () => {
    const f: FetchFn = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.org/x' } });
    const lookup = async (h: string) => (h === 'evil.example.org' ? [{ address: '192.168.0.9', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
    await expect(fetchSpec('https://api.example.com/a', { fetch: f, lookup })).rejects.toThrow(/private/i);
  });

  it('caps redirects at 3', async () => {
    let n = 0;
    const f: FetchFn = async () => new Response(null, { status: 302, headers: { location: `/hop${++n}` } });
    await expect(fetchSpec('https://api.example.com/start', deps(f))).rejects.toThrow(/too many redirects/i);
    expect(n).toBe(4); // initial + 3 redirects followed, the 4th redirect response is refused
  });

  it('never sends credentials/cookies and uses manual redirect mode', async () => {
    const f = vi.fn<FetchFn>(async () => textResponse(fixture('petstore.json')));
    await fetchSpec('https://api.example.com/o.json', deps(f));
    const init = f.mock.calls[0]?.[1];
    expect(init?.redirect).toBe('manual');
    expect(init?.credentials).toBe('omit');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects an unsafe URL before fetching', async () => {
    const f = vi.fn<FetchFn>();
    await expect(fetchSpec('http://127.0.0.1/o.json', deps(f))).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('summarizeSpec', () => {
  it('summarises an OpenAPI 3 document', () => {
    const s = summarizeSpec(json('petstore.json')) as Record<string, unknown>;
    expect(s.title).toBe('Petstore');
    expect(s.version).toBe('1.2.0');
    expect(s.description).toBe('A tiny pet store API used for tests.');
    expect(s.servers).toEqual(['https://petstore.example.com/v1', 'https://staging.petstore.example.com/v1']);
    expect(s.securitySchemes).toEqual([
      { name: 'apiKey', type: 'apiKey' },
      { name: 'oauth', type: 'oauth2' },
    ]);
    expect(s.tags).toEqual(['pets', 'store']);
    expect(s.totalOperations).toBe(5);
    expect(s.truncated).toBe(false);
    expect(s.operations).toEqual([
      { method: 'GET', path: '/pets', operationId: 'listPets', summary: 'List pets' },
      { method: 'POST', path: '/pets', operationId: 'createPet', summary: 'Create a pet' },
      { method: 'GET', path: '/pets/{petId}', operationId: 'getPet', summary: 'Get a pet' },
      { method: 'DELETE', path: '/pets/{petId}', summary: 'Delete a pet' },
      { method: 'GET', path: '/store/inventory', operationId: 'getInventory', summary: 'Inventory' },
    ]);
  });

  it('summarises YAML (3.1) too', async () => {
    const spec = await fetchSpec('https://x.example.com/t.yaml', { fetch: fetchReturning(fixture('tasks.yaml')), lookup: publicLookup });
    const s = summarizeSpec(spec) as Record<string, unknown>;
    expect(s.title).toBe('Tasks API');
    expect(s.totalOperations).toBe(2);
    expect(s.tags).toEqual([]);
    expect(s.servers).toEqual([]);
  });

  it('summarises Swagger 2.0 (servers derived from host/basePath/schemes)', () => {
    const s = summarizeSpec(json('swagger2.json')) as Record<string, unknown>;
    expect(s.title).toBe('Legacy Orders');
    expect(s.servers).toEqual(['https://api.legacy.example.com/v2']);
    expect(s.securitySchemes).toEqual([
      { name: 'basic', type: 'basic' },
      { name: 'key', type: 'apiKey' },
    ]);
    expect(s.totalOperations).toBe(2);
  });

  it('truncates the operation list and flags it', () => {
    const s = summarizeSpec(json('petstore.json'), { maxOperations: 2 }) as { operations: unknown[]; truncated: boolean; totalOperations: number };
    expect(s.operations).toHaveLength(2);
    expect(s.truncated).toBe(true);
    expect(s.totalOperations).toBe(5);
  });

  it('truncates a long description', () => {
    const spec = json('petstore.json');
    (spec.info as { description: string }).description = 'x'.repeat(5000);
    const s = summarizeSpec(spec) as { description: string };
    expect(s.description.length).toBeLessThan(700);
    expect(s.description.endsWith('…')).toBe(true);
  });
});

describe('describeOperation', () => {
  it('finds by operationId, merging path-level params and resolving $ref params', () => {
    const d = describeOperation(json('petstore.json'), 'listPets') as Record<string, unknown>;
    expect(d.operationId).toBe('listPets');
    expect(d.method).toBe('GET');
    expect(d.path).toBe('/pets');
    expect(d.parameters).toEqual([
      { name: 'X-Trace', in: 'header', required: false, type: 'string' },
      { name: 'limit', in: 'query', required: false, type: 'integer' },
      { name: 'status', in: 'query', required: false, type: 'string' },
    ]);
    expect(d.responses).toEqual([
      { status: '200', description: 'A list of pets' },
      { status: 'default', description: 'unexpected error' },
    ]);
    expect(d.security).toEqual([{ apiKey: [] }]); // inherited from the global requirement
  });

  it('finds by "METHOD /path" (case/space tolerant) and shows requestBody + security', () => {
    const d = describeOperation(json('petstore.json'), 'post  /pets') as Record<string, unknown>;
    expect(d.operationId).toBe('createPet');
    expect(d.requestBody).toEqual({
      required: true,
      content: [
        { contentType: 'application/json', type: 'object', properties: ['name', 'tag'] },
        { contentType: 'application/xml', type: 'object', properties: ['name', 'tag'] },
      ],
    });
    expect(d.security).toEqual([{ oauth: ['write:pets'] }]);
  });

  it('resolves allOf property names through $refs', () => {
    const spec = json('petstore.json') as {
      paths: Record<string, Record<string, { requestBody?: unknown }>>;
    };
    spec.paths['/pets']!['post']!.requestBody = {
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
    };
    const d = describeOperation(spec, 'createPet') as { requestBody: { content: { properties: string[] }[] } };
    expect(d.requestBody.content[0]?.properties).toEqual(['name', 'tag', 'id']);
  });

  it('handles an operation without operationId', () => {
    const d = describeOperation(json('petstore.json'), 'DELETE /pets/{petId}') as Record<string, unknown>;
    expect(d.operationId).toBeUndefined();
    expect(d.summary).toBe('Delete a pet');
  });

  it('handles Swagger 2.0 (body param -> requestBody, param type)', () => {
    const list = describeOperation(json('swagger2.json'), 'listOrders') as { parameters: unknown[] };
    expect(list.parameters).toEqual([{ name: 'page', in: 'query', required: false, type: 'integer' }]);
    const create = describeOperation(json('swagger2.json'), 'createOrder') as { requestBody: unknown; parameters: unknown[] };
    expect(create.parameters).toEqual([]);
    expect(create.requestBody).toEqual({
      required: true,
      content: [{ contentType: 'application/json', type: 'object', properties: ['id', 'total'] }],
    });
  });

  it('throws a helpful error for an unknown operation, listing candidates', () => {
    expect(() => describeOperation(json('petstore.json'), 'nopeOp')).toThrow(/not found.*listPets/is);
  });

  it('survives $ref cycles, missing refs and remote refs', () => {
    const d = describeOperation(json('refs.json'), 'createNode') as {
      parameters: { name: string; type: string }[];
      requestBody: { content: { properties: string[] }[] };
      responses: { status: string; description: string }[];
    };
    expect(d.parameters.find((p) => p.name === 'loopy')?.type).toMatch(/circular/i);
    expect(d.parameters.find((p) => p.name === 'missing')?.type).toMatch(/unresolved/i);
    expect(d.parameters.find((p) => p.name === 'remote')?.type).toMatch(/unresolved|external/i);
    expect(d.requestBody.content[0]?.properties).toEqual(expect.arrayContaining(['value', 'next', 'cycProp']));
    expect(d.responses).toEqual([{ status: '200', description: 'all good' }]);
  });

  it('enforces a $ref depth limit', () => {
    const schemas: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) schemas[`S${i}`] = { $ref: `#/components/schemas/S${i + 1}` };
    schemas.S60 = { type: 'string' };
    const spec = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: { '/x': { get: { operationId: 'deep', parameters: [{ name: 'p', in: 'query', schema: { $ref: '#/components/schemas/S0' } }], responses: {} } } },
      components: { schemas },
    };
    const d = describeOperation(spec, 'deep') as { parameters: { type: string }[] };
    expect(d.parameters[0]?.type).toMatch(/depth|too deep/i);
  });
});

describe('runOpenapiInspect / openapi_inspect tool', () => {
  const deps = (body: string, init?: ResponseInit) => ({ fetch: fetchReturning(body, init), lookup: publicLookup });
  const url = 'https://api.example.com/openapi.json';

  it('returns a JSON summary string without `operation`', async () => {
    const out = await runOpenapiInspect({ specUrl: url, maxOperations: 40 }, deps(fixture('petstore.json')));
    const parsed = unwrap<{ title: string; totalOperations: number }>(out);
    expect(parsed.title).toBe('Petstore');
    expect(parsed.totalOperations).toBe(5);
  });

  it('returns operation detail with `operation`', async () => {
    const out = await runOpenapiInspect({ specUrl: url, operation: 'getPet', maxOperations: 40 }, deps(fixture('petstore.json')));
    expect(unwrap<{ operationId: string }>(out).operationId).toBe('getPet');
  });

  it('returns an error string (never throws) for unsafe URLs, bad JSON, unknown op', async () => {
    const a = await runOpenapiInspect({ specUrl: 'http://127.0.0.1/x', maxOperations: 40 }, deps('{}'));
    expect(a).toMatch(/^Error:/);
    const b = await runOpenapiInspect({ specUrl: url, maxOperations: 40 }, deps('{oops'));
    expect(b).toMatch(/^Error:.*invalid json/i);
    const c = await runOpenapiInspect({ specUrl: url, operation: 'zzz', maxOperations: 40 }, deps(fixture('petstore.json')));
    expect(c).toMatch(/^Error:.*not found/i);
  });

  it('bounds output to ~12K chars, keeping JSON valid when summarising', async () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) {
      paths[`/resource-number-${i}/with/a/fairly/long/path/segment`] = {
        get: { operationId: `operationNumber${i}`, summary: `A reasonably long summary for operation number ${i} to inflate size` },
      };
    }
    const big = JSON.stringify({ openapi: '3.0.0', info: { title: 'Big', version: '1' }, paths });
    const out = await runOpenapiInspect({ specUrl: url, maxOperations: 200 }, deps(big));
    expect(out.length).toBeLessThanOrEqual(12_000);
    const parsed = unwrap<{ truncated: boolean; totalOperations: number; operations: unknown[] }>(out);
    expect(parsed.truncated).toBe(true);
    expect(parsed.totalOperations).toBe(500);
    expect(parsed.operations.length).toBeLessThan(200);
  });

  it('truncates oversized operation detail with a marker', async () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 2000; i++) props[`property_number_${i}_with_long_name`] = { type: 'string' };
    const big = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Big', version: '1' },
      paths: { '/x': { post: { operationId: 'huge', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: props } } } }, responses: {} } } },
    });
    const out = await runOpenapiInspect({ specUrl: url, operation: 'huge', maxOperations: 40 }, deps(big));
    expect(out.length).toBeLessThanOrEqual(12_000);
  });

  it('is a Strands tool named openapi_inspect with a validated schema', () => {
    expect(openapiInspect.name).toBe('openapi_inspect');
    const schema = openapiInspect.toolSpec.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['specUrl', 'operation', 'maxOperations']));
    expect(schema.required).toEqual(['specUrl']);
  });

  it('tool.invoke returns an error string (not a throw) for a blocked URL', async () => {
    const out = await openapiInspect.invoke({ specUrl: 'https://169.254.169.254/latest/meta-data', maxOperations: 40 });
    expect(String(out)).toMatch(/^Error:/);
  });
});
