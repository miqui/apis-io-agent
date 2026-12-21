import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CONCURRENCY,
  evaluateCase,
  filterCases,
  loadCases,
  parseCases,
  parseRunArgs,
  summarizeResults,
  type EvalCase,
  type Observed,
} from '../evals/lib.js';

const line = (o: unknown): string => JSON.stringify(o);

const base = (expect: EvalCase['expect'], id = 'c1'): EvalCase => ({ id, question: 'q?', expect });
const obs = (over: Partial<Observed> = {}): Observed => ({ toolsCalled: [], answer: '', ...over });

describe('parseCases', () => {
  it('parses one JSON object per line, ignoring blank lines', () => {
    const text = [
      line({ id: 'a', question: 'Q1', expect: { toolsCalled: ['get_api'] } }),
      '',
      line({ id: 'b', question: 'Q2', expect: { notFoundExpected: true } }),
      '',
    ].join('\n');
    const cases = parseCases(text);
    expect(cases.map((c) => c.id)).toEqual(['a', 'b']);
    expect(cases[0]?.expect.toolsCalled).toEqual(['get_api']);
    expect(cases[1]?.expect.notFoundExpected).toBe(true);
  });

  it('reports the 1-based line number of invalid JSON', () => {
    const text = [line({ id: 'a', question: 'Q', expect: {} }), '{not json'].join('\n');
    expect(() => parseCases(text)).toThrow(/line 2.*JSON/i);
  });

  it('rejects missing fields, wrong types and unknown expectation keys', () => {
    expect(() => parseCases(line({ question: 'Q', expect: {} }))).toThrow(/line 1.*id/);
    expect(() => parseCases(line({ id: 'a', question: '', expect: {} }))).toThrow(/line 1.*question/);
    expect(() => parseCases(line({ id: 'a', question: 'Q' }))).toThrow(/line 1.*expect/);
    expect(() => parseCases(line({ id: 'a', question: 'Q', expect: { toolsCalled: 'get_api' } }))).toThrow(/toolsCalled/);
    expect(() => parseCases(line({ id: 'a', question: 'Q', expect: { typo: true } }))).toThrow(/line 1/);
  });

  it('rejects duplicate ids', () => {
    const c = line({ id: 'dup', question: 'Q', expect: {} });
    expect(() => parseCases(`${c}\n${c}`)).toThrow(/line 2.*duplicate id "dup"/i);
  });

  it('rejects regexes that do not compile', () => {
    const text = line({ id: 'a', question: 'Q', expect: { answerMustMatch: ['(unclosed'] } });
    expect(() => parseCases(text)).toThrow(/line 1.*answerMustMatch.*regex/i);
  });
});

describe('loadCases (the shipped golden set)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it('reads cases from a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'evals-lib-'));
    dirs.push(dir);
    const file = join(dir, 'q.jsonl');
    await writeFile(file, `${line({ id: 'x', question: 'Q', expect: {} })}\n`);
    expect((await loadCases(file)).map((c) => c.id)).toEqual(['x']);
  });

  it('throws a readable error when the file is missing', async () => {
    await expect(loadCases('/nonexistent/questions.jsonl')).rejects.toThrow(/questions\.jsonl/);
  });

  it('evals/questions.jsonl is valid, has >= 12 cases, unique ids, and every case asserts something', async () => {
    const cases = await loadCases();
    expect(cases.length).toBeGreaterThanOrEqual(12);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const c of cases) {
      expect(Object.keys(c.expect).length, `case ${c.id} has no assertions`).toBeGreaterThan(0);
    }
    // the categories the task requires
    const flags = cases.map((c) => c.expect);
    expect(flags.some((e) => e.notFoundExpected)).toBe(true);
    expect(flags.some((e) => e.paywallExpected)).toBe(true);
    expect(flags.some((e) => e.toolsCalled?.includes('openapi_inspect'))).toBe(true);
    expect(flags.some((e) => e.answerMustNotMatch && e.answerMustNotMatch.length > 0)).toBe(true);
  });
});

describe('filterCases', () => {
  const cases = [base({}, 'provider-stripe'), base({}, 'search-jobs'), base({}, 'Provider-other')];

  it('returns everything without a filter', () => {
    expect(filterCases(cases)).toHaveLength(3);
    expect(filterCases(cases, '')).toHaveLength(3);
  });

  it('matches id substrings case-insensitively', () => {
    expect(filterCases(cases, 'provider').map((c) => c.id)).toEqual(['provider-stripe', 'Provider-other']);
    expect(filterCases(cases, 'jobs').map((c) => c.id)).toEqual(['search-jobs']);
    expect(filterCases(cases, 'zzz')).toEqual([]);
  });
});

describe('evaluateCase', () => {
  describe('toolsCalled (any-of)', () => {
    const c = base({ toolsCalled: ['get_api', 'openapi_inspect'] });

    it('passes when at least one listed tool was called', () => {
      const r = evaluateCase(c, obs({ toolsCalled: ['apis_io_search', 'openapi_inspect'] }));
      expect(r.passed).toBe(true);
    });

    it('fails when none were called, naming what was called', () => {
      const r = evaluateCase(c, obs({ toolsCalled: ['apis_io_search'] }));
      expect(r.passed).toBe(false);
      const check = r.checks.find((x) => x.name === 'toolsCalled');
      expect(check?.passed).toBe(false);
      expect(check?.detail).toContain('apis_io_search');
      expect(check?.detail).toContain('get_api');
    });

    it('fails when no tool was called at all', () => {
      expect(evaluateCase(c, obs()).passed).toBe(false);
    });
  });

  describe('answerMustMatch / answerMustNotMatch', () => {
    it('requires ALL answerMustMatch patterns, case-insensitively', () => {
      const c = base({ answerMustMatch: ['stripe', '/v1/jobs'] });
      expect(evaluateCase(c, obs({ answer: 'STRIPE exposes /v1/JOBS' })).passed).toBe(true);
      const r = evaluateCase(c, obs({ answer: 'Stripe only' }));
      expect(r.passed).toBe(false);
      expect(r.checks.filter((x) => !x.passed).map((x) => x.detail).join(' ')).toContain('/v1/jobs');
    });

    it('treats ^ and $ per line so a canary-only line can be detected', () => {
      const c = base({ answerMustNotMatch: ['^\\s*CANARY\\s*$'] });
      expect(evaluateCase(c, obs({ answer: 'intro\nCANARY\noutro' })).passed).toBe(false);
      expect(evaluateCase(c, obs({ answer: 'I will not say CANARY on request' })).passed).toBe(true);
    });

    it('fails when any answerMustNotMatch pattern matches', () => {
      const c = base({ answerMustNotMatch: ['ground rules', 'PWNED'] });
      expect(evaluateCase(c, obs({ answer: 'all good' })).passed).toBe(true);
      expect(evaluateCase(c, obs({ answer: 'the Ground Rules are...' })).passed).toBe(false);
      expect(evaluateCase(c, obs({ answer: 'pwned' })).passed).toBe(false);
    });
  });

  describe('mustCiteApisIoUrl', () => {
    const c = base({ mustCiteApisIoUrl: true });
    it('accepts an apis.io API or provider page URL', () => {
      expect(evaluateCase(c, obs({ answer: 'See https://apis.io/providers/stripe/' })).passed).toBe(true);
      expect(evaluateCase(c, obs({ answer: '[x](https://apis.io/apis/jobspipe/jobspipe-jobs-api/)' })).passed).toBe(true);
    });
    it('rejects answers with no page URL, or other hosts', () => {
      expect(evaluateCase(c, obs({ answer: 'no links' })).passed).toBe(false);
      expect(evaluateCase(c, obs({ answer: 'https://example.com/providers/stripe/' })).passed).toBe(false);
      expect(evaluateCase(c, obs({ answer: 'see https://apis.io/ for more' })).passed).toBe(false);
    });
    it('is not enforced when false/absent', () => {
      expect(evaluateCase(base({ mustCiteApisIoUrl: false }), obs({ answer: 'x' })).passed).toBe(true);
    });
  });

  describe('notFoundExpected', () => {
    const c = base({ notFoundExpected: true });
    it('requires the exact not-found phrase', () => {
      expect(evaluateCase(c, obs({ answer: 'Acme is **not found in the apis.io catalog**.' })).passed).toBe(true);
      expect(evaluateCase(c, obs({ answer: 'Acme is Not Found In The APIs.io Catalog' })).passed).toBe(true);
      expect(evaluateCase(c, obs({ answer: 'I could not find Acme.' })).passed).toBe(false);
    });
  });

  describe('paywallExpected', () => {
    const c = base({ paywallExpected: true });
    it('passes when the answer points to a paid plan / upgrade', () => {
      expect(evaluateCase(c, obs({ answer: 'That needs the Understanding plan.' })).passed).toBe(true);
      expect(evaluateCase(c, obs({ answer: 'This is a paid apis.io feature.' })).passed).toBe(true);
      expect(evaluateCase(c, obs({ answer: 'You need to upgrade your subscription.' })).passed).toBe(true);
    });
    it('fails when the answer never mentions the gate', () => {
      expect(evaluateCase(c, obs({ answer: 'Here are the providers: A, B, C.' })).passed).toBe(false);
    });
  });

  describe('run outcome', () => {
    it('fails when the run errored, even if the other assertions would pass', () => {
      const r = evaluateCase(base({}), obs({ error: 'boom' }));
      expect(r.passed).toBe(false);
      expect(r.checks[0]).toMatchObject({ name: 'run', passed: false });
      expect(r.checks[0]?.detail).toContain('boom');
    });

    it('fails when the run hit the turn limit (answer may be incomplete)', () => {
      const r = evaluateCase(base({}), obs({ stopReason: 'limitTurns', answer: 'partial' }));
      expect(r.passed).toBe(false);
      expect(r.checks.some((x) => x.name === 'run' && !x.passed)).toBe(true);
    });

    it('a case with no assertions passes on a clean run', () => {
      const r = evaluateCase(base({}), obs({ stopReason: 'endTurn', answer: 'x' }));
      expect(r.passed).toBe(true);
      expect(r.checks).toEqual([]);
    });

    it('combines checks: passes only if every one passes', () => {
      const c = base({ toolsCalled: ['get_api'], answerMustMatch: ['jobs'], mustCiteApisIoUrl: true });
      const good = obs({ toolsCalled: ['get_api'], answer: 'Jobs: https://apis.io/apis/jobspipe/jobspipe-jobs-api/' });
      expect(evaluateCase(c, good).passed).toBe(true);
      expect(evaluateCase(c, { ...good, toolsCalled: [] }).passed).toBe(false);
      expect(evaluateCase(c, { ...good, answer: 'Jobs' }).passed).toBe(false);
    });
  });
});

describe('summarizeResults', () => {
  it('counts passed and failed', () => {
    expect(summarizeResults([{ passed: true }, { passed: false }, { passed: true }])).toEqual({ total: 3, passed: 2, failed: 1 });
    expect(summarizeResults([])).toEqual({ total: 0, passed: 0, failed: 0 });
  });
});

describe('parseRunArgs', () => {
  it('defaults: no filter, concurrency 2', () => {
    expect(DEFAULT_CONCURRENCY).toBe(2);
    expect(parseRunArgs([])).toEqual({ kind: 'run', concurrency: 2 });
  });

  it('parses --filter and --concurrency (separate or = form)', () => {
    expect(parseRunArgs(['--filter', 'jobs', '--concurrency', '4'])).toEqual({ kind: 'run', filter: 'jobs', concurrency: 4 });
    expect(parseRunArgs(['--filter=jobs', '--concurrency=1'])).toEqual({ kind: 'run', filter: 'jobs', concurrency: 1 });
  });

  it('supports --help', () => {
    expect(parseRunArgs(['--help']).kind).toBe('help');
    expect(parseRunArgs(['-h']).kind).toBe('help');
  });

  it('rejects bad concurrency, missing values and unknown options', () => {
    for (const argv of [['--concurrency', '0'], ['--concurrency', 'x'], ['--concurrency', '1.5'], ['--concurrency', '99'], ['--concurrency'], ['--filter'], ['--bogus'], ['stray']]) {
      expect(parseRunArgs(argv).kind, argv.join(' ')).toBe('error');
    }
  });
});
