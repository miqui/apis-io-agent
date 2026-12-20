import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { tool } from '@strands-agents/sdk';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Limits                                                                      */
/* -------------------------------------------------------------------------- */

export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_SPEC_BYTES = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const MAX_OUTPUT_CHARS = 12_000;
export const DEFAULT_MAX_OPERATIONS = 40;
export const MAX_MAX_OPERATIONS = 200;

const MAX_REF_DEPTH = 32; // length of a $ref -> $ref -> ... chain we are willing to follow
const MAX_SCHEMA_DEPTH = 8; // allOf/oneOf/anyOf nesting we are willing to walk
const MAX_ARRAY_DEPTH = 3; // array<array<...>> rendering
const MAX_PROPERTY_NAMES = 100;
const DESCRIPTION_CHARS = 500;
const TRUNCATION_MARKER = '\n…[truncated: output exceeded the size limit]';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

/* -------------------------------------------------------------------------- */
/* URL safety (SSRF guard)                                                     */
/* -------------------------------------------------------------------------- */

export type LookupResult = { address: string; family: number };
export type DnsLookupFn = (hostname: string) => Promise<LookupResult[]>;

export interface SafeUrlDeps {
  /** Injectable DNS resolver (tests). Defaults to `dns.lookup(host, {all: true})`. */
  lookup?: DnsLookupFn;
}

export interface FetchSpecDeps extends SafeUrlDeps {
  /** Injectable fetch (tests). Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

const defaultLookup: DnsLookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

function parseIPv4(text: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const parts = m.slice(1, 5).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return parts as [number, number, number, number];
}

function parseIPv6(input: string): number[] | null {
  let text = input.split('%')[0] ?? '';
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  // Embedded dotted-quad tail (e.g. ::ffff:127.0.0.1) -> two hex groups.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] ?? '');
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = toGroups(halves[1] ?? '');
  if (!rest) return null;
  const fill = 8 - head.length - rest.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}

function isBlockedIPv4([a, b, c]: number[]): boolean {
  const [o1, o2, o3] = [a ?? 0, b ?? 0, c ?? 0];
  return (
    o1 === 0 || // "this network" / unspecified
    o1 === 10 || // private
    (o1 === 100 && o2 >= 64 && o2 <= 127) || // CGNAT
    o1 === 127 || // loopback
    (o1 === 169 && o2 === 254) || // link-local, incl. cloud metadata
    (o1 === 172 && o2 >= 16 && o2 <= 31) || // private
    (o1 === 192 && o2 === 0 && o3 === 0) || // IETF protocol assignments
    (o1 === 192 && o2 === 0 && o3 === 2) || // documentation
    (o1 === 192 && o2 === 168) || // private
    (o1 === 198 && (o2 === 18 || o2 === 19)) || // benchmarking
    (o1 === 198 && o2 === 51 && o3 === 100) || // documentation
    (o1 === 203 && o2 === 0 && o3 === 113) || // documentation
    o1 >= 224 // multicast + reserved + broadcast
  );
}

function isBlockedIPv6(g: number[]): boolean {
  const at = (i: number): number => g[i] ?? 0;
  const embeddedV4 = (hi: number, lo: number): number[] => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  if (g.slice(0, 5).every((x) => x === 0) && at(5) === 0xffff) return isBlockedIPv4(embeddedV4(at(6), at(7))); // v4-mapped
  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::, ::1, v4-compatible
  if (at(0) === 0x64 && at(1) === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isBlockedIPv4(embeddedV4(at(6), at(7))); // NAT64
  if (at(0) === 0x2002) return isBlockedIPv4(embeddedV4(at(1), at(2))); // 6to4
  if (at(0) === 0x2001 && at(1) === 0) return true; // Teredo
  if (at(0) === 0x2001 && at(1) === 0x0db8) return true; // documentation
  if ((at(0) & 0xffc0) === 0xfe80) return true; // link-local
  if ((at(0) & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
  if ((at(0) & 0xfe00) === 0xfc00) return true; // unique local
  if ((at(0) & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True when an IP literal (v4 or v6) is private, loopback, link-local, multicast or otherwise non-public. */
export function isBlockedAddress(address: string): boolean {
  const bare = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  const v4 = parseIPv4(bare);
  if (v4) return isBlockedIPv4(v4);
  const v6 = parseIPv6(bare);
  if (v6) return isBlockedIPv6(v6);
  return true; // unparseable -> fail closed
}

const BLOCKED_REASON = 'private, loopback or link-local address';

/**
 * Validates that `rawUrl` is safe to fetch server-side: https only, no credentials, and neither an IP
 * literal nor a DNS name resolving to a private/loopback/link-local address. Returns the parsed URL.
 *
 * Note: DNS is resolved here and again by `fetch`; a hostile DNS server could in theory change its
 * answer in between (rebinding). This guard is defence-in-depth for an LLM tool, not a sandbox.
 */
export async function assertSafeSpecUrl(rawUrl: string, deps: SafeUrlDeps = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl.slice(0, 200)}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`Only https URLs are allowed (got ${url.protocol.replace(':', '')})`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('URLs containing credentials (user:pass@) are not allowed');
  }
  const host = url.hostname.replace(/\.$/, '').toLowerCase();
  if (host === '') throw new Error('URL has no hostname');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error(`Refusing to fetch ${host}: localhost is a ${BLOCKED_REASON}`);
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bare) !== 0) {
    if (isBlockedAddress(bare)) throw new Error(`Refusing to fetch ${host}: ${BLOCKED_REASON}`);
    return url;
  }
  let addresses: LookupResult[];
  try {
    addresses = await (deps.lookup ?? defaultLookup)(bare);
  } catch (err) {
    throw new Error(`Could not resolve host ${bare}: ${errorMessage(err)}`, { cause: err });
  }
  if (addresses.length === 0) throw new Error(`Could not resolve host ${bare}: no addresses`);
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      throw new Error(`Refusing to fetch ${bare}: it resolves to a ${BLOCKED_REASON} (${address})`);
    }
  }
  return url;
}

/* -------------------------------------------------------------------------- */
/* Fetching + parsing                                                          */
/* -------------------------------------------------------------------------- */

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function readBodyCapped(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const tooLarge = (): Error => new Error(`Spec is too large: exceeds the ${Math.round(maxBytes / (1024 * 1024))}MB limit`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

function parseSpecText(text: string): unknown {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (trimmed === '') throw new Error('Spec is empty');
  let doc: unknown;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      doc = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid JSON in spec: ${errorMessage(err)}`, { cause: err });
    }
  } else {
    try {
      doc = parseYaml(trimmed, { maxAliasCount: 100 });
    } catch (err) {
      throw new Error(`Invalid YAML in spec: ${errorMessage(err).split('\n')[0] ?? 'parse error'}`, { cause: err });
    }
  }
  if (!isRecord(doc) || (typeof doc.openapi !== 'string' && typeof doc.swagger !== 'string' && !('openapi' in doc) && !('swagger' in doc))) {
    throw new Error('Document is not an OpenAPI/Swagger spec (no top-level "openapi" or "swagger" field)');
  }
  return doc;
}

/**
 * Fetches and parses an OpenAPI/Swagger document (JSON or YAML) safely: SSRF-validated at every hop,
 * manual redirects (max 3), 15s overall timeout, 2MB hard cap enforced while streaming.
 */
export async function fetchSpec(specUrl: string, deps: FetchSpecDeps = {}): Promise<unknown> {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? MAX_SPEC_BYTES;
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = (): Error => new Error(`Fetching the spec timed out after ${timeoutMs}ms`);

  let current = specUrl;
  try {
    for (let hop = 0; ; hop++) {
      const url = await assertSafeSpecUrl(current, deps);
      const response = await doFetch(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal,
        headers: {
          accept: 'application/json, application/yaml, text/yaml, text/plain;q=0.8, */*;q=0.5',
          'user-agent': 'apis-io-agent/0.1 (+openapi_inspect)',
        },
      });
      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) throw new Error(`Redirect (HTTP ${response.status}) without a Location header`);
        if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
        try {
          current = new URL(location, url).toString();
        } catch {
          throw new Error(`Redirect to an invalid URL: ${location.slice(0, 200)}`);
        }
        continue; // next loop iteration re-validates the new target
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Fetching the spec failed: HTTP ${response.status}`);
      }
      return parseSpecText(await readBodyCapped(response, maxBytes, signal));
    }
  } catch (err) {
    if (signal.aborted) throw timedOut();
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/* -------------------------------------------------------------------------- */
/* Spec helpers ($ref resolution etc.)                                         */
/* -------------------------------------------------------------------------- */

type Obj = Record<string, unknown>;

function isRecord(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asRecord(v: unknown): Obj {
  return isRecord(v) ? v : {};
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function truncateText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function optionalText(v: unknown, max = DESCRIPTION_CHARS): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? truncateText(v.trim(), max) : undefined;
}

function resolvePointer(spec: unknown, ref: string): unknown {
  let node: unknown = spec;
  for (const raw of ref.slice(2).split('/')) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      seg = raw;
    }
    seg = seg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(node)) node = node[Number(seg)];
    else if (isRecord(node)) node = Object.hasOwn(node, seg) ? node[seg] : undefined;
    else return undefined;
  }
  return node;
}

type Resolved = { value: unknown; problem?: undefined } | { value?: undefined; problem: string };

/** Follows a local `$ref` chain (with cycle guard + depth limit). Non-ref nodes are returned as-is. */
function resolveRef(spec: unknown, node: unknown): Resolved {
  let current = node;
  const seen = new Set<string>();
  while (isRecord(current) && typeof current.$ref === 'string') {
    const ref = current.$ref;
    if (!ref.startsWith('#/')) return { problem: `unresolved external $ref ${truncateText(ref, 120)}` };
    if (seen.has(ref)) return { problem: `circular $ref ${ref}` };
    if (seen.size >= MAX_REF_DEPTH) return { problem: `$ref depth limit exceeded (${MAX_REF_DEPTH})` };
    seen.add(ref);
    const target = resolvePointer(spec, ref);
    if (target === undefined) return { problem: `unresolved $ref ${ref}` };
    current = target;
  }
  return { value: current };
}

/** Short type label for a schema (`string`, `integer`, `array<object>`, `(circular $ref ...)`). */
function schemaType(spec: unknown, schema: unknown, arrayDepth = 0): string {
  const r = resolveRef(spec, schema);
  if (r.problem !== undefined) return `(${r.problem})`;
  const s = r.value;
  if (!isRecord(s)) return 'unknown';
  let type: string;
  if (typeof s.type === 'string') type = s.type;
  else if (Array.isArray(s.type)) type = s.type.filter((t) => typeof t === 'string').join('|') || 'unknown';
  else if (isRecord(s.properties) || Array.isArray(s.allOf)) type = 'object';
  else if (Array.isArray(s.oneOf)) type = 'oneOf';
  else if (Array.isArray(s.anyOf)) type = 'anyOf';
  else if (Array.isArray(s.enum)) type = 'enum';
  else type = 'unknown';
  if (type === 'array' && s.items !== undefined) {
    return arrayDepth >= MAX_ARRAY_DEPTH ? 'array' : `array<${schemaType(spec, s.items, arrayDepth + 1)}>`;
  }
  return type;
}

/** Collects top-level property names, merging allOf/oneOf/anyOf, with a cycle guard across $refs. */
function collectProperties(spec: unknown, schema: unknown, names: Set<string>, seenRefs: Set<string>, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) return;
  if (isRecord(schema) && typeof schema.$ref === 'string') {
    if (seenRefs.has(schema.$ref)) return;
    seenRefs.add(schema.$ref);
  }
  const r = resolveRef(spec, schema);
  if (r.problem !== undefined || !isRecord(r.value)) return;
  const s = r.value;
  if (s.type === 'array' && s.items !== undefined) {
    collectProperties(spec, s.items, names, seenRefs, depth + 1);
    return;
  }
  for (const key of Object.keys(asRecord(s.properties))) names.add(key);
  for (const group of [s.allOf, s.oneOf, s.anyOf]) {
    for (const sub of asArray(group)) collectProperties(spec, sub, names, seenRefs, depth + 1);
  }
}

function propertyNames(spec: unknown, schema: unknown): string[] | undefined {
  const names = new Set<string>();
  collectProperties(spec, schema, names, new Set(), 0);
  if (names.size === 0) return undefined;
  const all = [...names];
  return all.length > MAX_PROPERTY_NAMES ? [...all.slice(0, MAX_PROPERTY_NAMES), `…(+${all.length - MAX_PROPERTY_NAMES} more)`] : all;
}

function bodyContentEntry(spec: unknown, contentType: string, schema: unknown): Obj {
  const properties = schema === undefined ? undefined : propertyNames(spec, schema);
  return {
    contentType,
    type: schema === undefined ? 'unknown' : schemaType(spec, schema),
    ...(properties ? { properties } : {}),
  };
}

function isSwagger2(spec: Obj): boolean {
  return typeof spec.swagger === 'string' || (typeof spec.openapi !== 'string' && isRecord(spec.definitions));
}

function requireSpec(spec: unknown): Obj {
  if (!isRecord(spec)) throw new Error('Spec is not an object');
  return spec;
}

/* -------------------------------------------------------------------------- */
/* Summary                                                                     */
/* -------------------------------------------------------------------------- */

interface OperationRef {
  method: HttpMethod;
  path: string;
  op: Obj;
  pathItem: Obj;
}

function listOperations(spec: Obj): OperationRef[] {
  const out: OperationRef[] = [];
  for (const path of Object.keys(asRecord(spec.paths)).sort()) {
    const pathItem = asRecord(asRecord(spec.paths)[path]);
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (isRecord(op)) out.push({ method, path, op, pathItem });
    }
  }
  return out;
}

function serversOf(spec: Obj): string[] {
  if (isSwagger2(spec)) {
    if (typeof spec.host !== 'string' || spec.host === '') return [];
    const schemes = asArray(spec.schemes).filter((s): s is string => typeof s === 'string');
    const basePath = typeof spec.basePath === 'string' ? spec.basePath : '';
    return (schemes.length > 0 ? schemes : ['https']).map((s) => `${s}://${spec.host as string}${basePath}`);
  }
  return asArray(spec.servers)
    .map((s) => asRecord(s).url)
    .filter((u): u is string => typeof u === 'string');
}

function securitySchemesOf(spec: Obj): { name: string; type: string }[] {
  const defs = isSwagger2(spec) ? asRecord(spec.securityDefinitions) : asRecord(asRecord(spec.components).securitySchemes);
  return Object.entries(defs).map(([name, def]) => {
    const r = resolveRef(spec, def);
    const type = r.problem === undefined ? asRecord(r.value).type : undefined;
    return { name, type: typeof type === 'string' ? type : 'unknown' };
  });
}

function tagsOf(spec: Obj, ops: OperationRef[]): string[] {
  const declared = asArray(spec.tags)
    .map((t) => asRecord(t).name)
    .filter((n): n is string => typeof n === 'string');
  const used = new Set<string>();
  for (const { op } of ops) for (const t of asArray(op.tags)) if (typeof t === 'string') used.add(t);
  const extra = [...used].filter((t) => !declared.includes(t)).sort();
  return [...new Set([...declared, ...extra])];
}

export interface SummarizeOptions {
  maxOperations?: number;
}

/** Compact, model-friendly overview of a spec. Does not bound output size (see `renderBounded`). */
export function summarizeSpec(spec: unknown, opts: SummarizeOptions = {}): Obj {
  const doc = requireSpec(spec);
  const max = Math.max(1, Math.min(opts.maxOperations ?? DEFAULT_MAX_OPERATIONS, MAX_MAX_OPERATIONS));
  const info = asRecord(doc.info);
  const ops = listOperations(doc);
  const shown = ops.slice(0, max).map(({ method, path, op }) => ({
    method: method.toUpperCase(),
    path,
    ...(typeof op.operationId === 'string' ? { operationId: op.operationId } : {}),
    ...(optionalText(op.summary, 160) !== undefined ? { summary: optionalText(op.summary, 160) } : {}),
  }));
  return {
    spec: isSwagger2(doc) ? `Swagger ${String(doc.swagger ?? '2.0')}` : `OpenAPI ${String(doc.openapi ?? '3.x')}`,
    title: typeof info.title === 'string' ? info.title : undefined,
    version: typeof info.version === 'string' ? info.version : undefined,
    description: optionalText(info.description),
    servers: serversOf(doc).slice(0, 10),
    securitySchemes: securitySchemesOf(doc).slice(0, 20),
    tags: tagsOf(doc, ops).slice(0, 100),
    totalOperations: ops.length,
    operations: shown,
    truncated: ops.length > shown.length,
  };
}

/* -------------------------------------------------------------------------- */
/* Single operation                                                            */
/* -------------------------------------------------------------------------- */

function findOperation(spec: Obj, operation: string): OperationRef {
  const ops = listOperations(spec);
  const wanted = operation.trim();
  let found = ops.find((o) => o.op.operationId === wanted);
  if (!found) {
    const m = /^([A-Za-z]+)\s+(\S+)$/.exec(wanted);
    if (m) {
      const method = (m[1] ?? '').toLowerCase();
      const path = m[2] ?? '';
      const norm = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p);
      found = ops.find((o) => o.method === method && (o.path === path || norm(o.path) === norm(path)));
    }
  }
  found ??= ops.find((o) => typeof o.op.operationId === 'string' && o.op.operationId.toLowerCase() === wanted.toLowerCase());
  if (!found) {
    const candidates = ops.slice(0, 25).map((o) => (typeof o.op.operationId === 'string' ? o.op.operationId : `${o.method.toUpperCase()} ${o.path}`));
    throw new Error(
      `Operation "${truncateText(wanted, 100)}" not found. Use an operationId or "METHOD /path". ` +
        `Available (${ops.length} total): ${candidates.join(', ')}${ops.length > candidates.length ? ', …' : ''}`,
    );
  }
  return found;
}

function describeParameters(spec: Obj, found: OperationRef): { params: Obj[]; bodyParam?: Obj } {
  const merged = new Map<string, Obj>();
  let bodyParam: Obj | undefined;
  for (const raw of [...asArray(found.pathItem.parameters), ...asArray(found.op.parameters)]) {
    const r = resolveRef(spec, raw);
    if (r.problem !== undefined) {
      merged.set(`?:${merged.size}`, { name: '?', in: '?', required: false, type: `(${r.problem})` });
      continue;
    }
    const p = asRecord(r.value);
    const name = typeof p.name === 'string' ? p.name : '?';
    const where = typeof p.in === 'string' ? p.in : '?';
    if (where === 'body') {
      bodyParam = p;
      continue;
    }
    merged.set(`${where}:${name}`, {
      name,
      in: where,
      required: where === 'path' || p.required === true,
      type: schemaType(spec, p.schema ?? p),
    });
  }
  return { params: [...merged.values()], bodyParam };
}

function describeRequestBody(spec: Obj, found: OperationRef, bodyParam: Obj | undefined): Obj | undefined {
  if (isSwagger2(spec)) {
    if (!bodyParam) return undefined;
    const consumes = [...asArray(found.op.consumes), ...(found.op.consumes === undefined ? asArray(spec.consumes) : [])].filter(
      (c): c is string => typeof c === 'string',
    );
    return {
      required: bodyParam.required === true,
      content: (consumes.length > 0 ? consumes : ['application/json']).map((ct) => bodyContentEntry(spec, ct, bodyParam.schema)),
    };
  }
  if (found.op.requestBody === undefined) return undefined;
  const r = resolveRef(spec, found.op.requestBody);
  if (r.problem !== undefined) return { problem: r.problem };
  const rb = asRecord(r.value);
  return {
    required: rb.required === true,
    content: Object.entries(asRecord(rb.content)).map(([ct, media]) => bodyContentEntry(spec, ct, asRecord(media).schema)),
  };
}

function describeResponses(spec: Obj, op: Obj): Obj[] {
  return Object.entries(asRecord(op.responses)).map(([status, raw]) => {
    const r = resolveRef(spec, raw);
    if (r.problem !== undefined) return { status, description: `(${r.problem})` };
    const description = optionalText(asRecord(r.value).description, 200);
    return { status, ...(description !== undefined ? { description } : {}) };
  });
}

/** Detail for one operation, addressed by operationId or "METHOD /path". Throws a readable Error if absent. */
export function describeOperation(spec: unknown, operation: string): Obj {
  const doc = requireSpec(spec);
  const found = findOperation(doc, operation);
  const { params, bodyParam } = describeParameters(doc, found);
  const requestBody = describeRequestBody(doc, found, bodyParam);
  const tags = asArray(found.op.tags).filter((t): t is string => typeof t === 'string');
  return {
    ...(typeof found.op.operationId === 'string' ? { operationId: found.op.operationId } : {}),
    method: found.method.toUpperCase(),
    path: found.path,
    ...(optionalText(found.op.summary, 200) !== undefined ? { summary: optionalText(found.op.summary, 200) } : {}),
    ...(optionalText(found.op.description) !== undefined ? { description: optionalText(found.op.description) } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(found.op.deprecated === true ? { deprecated: true } : {}),
    parameters: params,
    ...(requestBody ? { requestBody } : {}),
    responses: describeResponses(doc, found.op),
    security: asArray(found.op.security ?? doc.security),
  };
}

/* -------------------------------------------------------------------------- */
/* Output bounding + tool                                                      */
/* -------------------------------------------------------------------------- */

function hardTruncate(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

/**
 * Serialises to compact JSON within `limit` chars. For summaries, drops trailing operations (keeping the
 * JSON valid, `truncated: true`) before resorting to a hard cut with a marker.
 */
export function renderBounded(value: Obj, limit = MAX_OUTPUT_CHARS): string {
  let text = JSON.stringify(value);
  if (text.length <= limit) return text;
  if (Array.isArray(value.operations)) {
    let ops = value.operations as unknown[];
    while (text.length > limit && ops.length > 0) {
      ops = ops.slice(0, Math.floor(ops.length * 0.8));
      text = JSON.stringify({ ...value, operations: ops, truncated: true });
    }
  }
  return hardTruncate(text, limit);
}

export interface OpenapiInspectInput {
  specUrl: string;
  operation?: string | undefined;
  maxOperations?: number | undefined;
}

/** Core of the tool: never throws; failures come back as an `Error: ...` string the model can read. */
export async function runOpenapiInspect(input: OpenapiInspectInput, deps: FetchSpecDeps = {}): Promise<string> {
  try {
    const spec = await fetchSpec(input.specUrl, deps);
    const result =
      input.operation !== undefined && input.operation.trim() !== ''
        ? describeOperation(spec, input.operation)
        : summarizeSpec(spec, { maxOperations: input.maxOperations ?? DEFAULT_MAX_OPERATIONS });
    return renderBounded(result);
  } catch (err) {
    return hardTruncate(`Error: ${errorMessage(err)}`, 2_000);
  }
}

const inputSchema = z.object({
  specUrl: z.string().url().describe('https URL of an OpenAPI 3.x or Swagger 2.0 document (JSON or YAML), e.g. the url returned by the apis.io get_openapi tool.'),
  operation: z
    .string()
    .min(1)
    .optional()
    .describe('Omit for a spec overview. Set to an operationId (e.g. "listPets") or "METHOD /path" (e.g. "GET /pets/{id}") for that operation\'s parameters, request body, responses and security.'),
  maxOperations: z
    .number()
    .int()
    .min(1)
    .max(MAX_MAX_OPERATIONS)
    .optional() // default applied in code: zod's .default() would mark the field "required" in the JSON schema
    .describe(`Max operations to list in the overview (default ${DEFAULT_MAX_OPERATIONS}, max ${MAX_MAX_OPERATIONS}).`),
});

export function createOpenapiInspectTool(deps: FetchSpecDeps = {}) {
  return tool({
    name: 'openapi_inspect',
    description:
      'Fetch an OpenAPI/Swagger spec from an https URL and return a compact JSON digest. Without `operation`: title, version, servers, ' +
      'security schemes, tags and an operation list (method, path, operationId, summary). With `operation`: that operation\'s parameters, ' +
      'request body, responses and security. Read-only; public https URLs only (private/loopback hosts are refused); specs over 2MB are refused. ' +
      'On failure returns a string starting with "Error:".',
    inputSchema,
    callback: (input) => runOpenapiInspect(input, deps),
  });
}

export const openapiInspect = createOpenapiInspectTool();
