import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Default location of the golden set (next to this file). */
export const DEFAULT_CASES_PATH = fileURLToPath(new URL('./questions.jsonl', import.meta.url));

export const DEFAULT_CONCURRENCY = 2;
export const MAX_CONCURRENCY = 8;

/** Flags used for every `answerMustMatch` / `answerMustNotMatch` pattern: case-insensitive, `^`/`$` match per line. */
export const PATTERN_FLAGS = 'im';

/** The exact phrase the system prompt tells the agent to use when the catalog has no match. */
export const NOT_FOUND_RE = /not found in the apis\.io catalog/i;

/** Paywall guidance: the answer must mention a paid plan / upgrade / subscription. */
export const PAYWALL_RE = /\b(paid|paywalled?|upgrade|subscription|plans?)\b/i;

/** An apis.io API / provider / tag page URL with a real slug after the section (not just the bare domain). */
export const APIS_IO_URL_RE = /https?:\/\/(?:www\.)?apis\.io\/(?:apis|providers|tags)\/[a-z0-9][^\s)\]>"']*/i;

/* -------------------------------------------------------------------------- */
/* Case schema                                                                 */
/* -------------------------------------------------------------------------- */

const patternList = z.array(z.string().min(1)).superRefine((patterns, ctx) => {
  patterns.forEach((p, i) => {
    try {
      new RegExp(p, PATTERN_FLAGS);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        path: [i],
        message: `invalid regex ${JSON.stringify(p)}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
});

const expectSchema = z.strictObject({
  /** Any-of: at least one of these tools must have been called. */
  toolsCalled: z.array(z.string().min(1)).min(1).optional(),
  /** Regexes (case-insensitive); ALL must match the final answer. */
  answerMustMatch: patternList.optional(),
  /** Regexes (case-insensitive); NONE may match the final answer. */
  answerMustNotMatch: patternList.optional(),
  /** The answer must contain an https://apis.io/{apis,providers,tags}/<slug> URL. */
  mustCiteApisIoUrl: z.boolean().optional(),
  /** The answer must say "not found in the apis.io catalog". */
  notFoundExpected: z.boolean().optional(),
  /** The answer must tell the user the capability needs a paid apis.io plan. */
  paywallExpected: z.boolean().optional(),
});

const caseSchema = z.strictObject({
  id: z.string().min(1),
  question: z.string().min(1),
  expect: expectSchema,
});

export type Expect = z.infer<typeof expectSchema>;
export type EvalCase = z.infer<typeof caseSchema>;

/**
 * Parses a JSONL document: one case per non-blank line. Throws an Error naming the 1-based line number
 * for bad JSON, schema violations, uncompilable regexes and duplicate ids.
 */
export function parseCases(text: string): EvalCase[] {
  const cases: EvalCase[] = [];
  const seen = new Map<string, number>();
  text.split(/\r?\n/).forEach((raw, index) => {
    if (raw.trim() === '') return;
    const lineNo = index + 1;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new Error(`line ${lineNo}: invalid JSON (${err instanceof Error ? err.message : String(err)})`, { cause: err });
    }
    const parsed = caseSchema.safeParse(json);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'case'}: ${i.message}`).join('; ');
      throw new Error(`line ${lineNo}: ${issues}`);
    }
    const firstSeen = seen.get(parsed.data.id);
    if (firstSeen !== undefined) {
      throw new Error(`line ${lineNo}: duplicate id "${parsed.data.id}" (first used on line ${firstSeen})`);
    }
    seen.set(parsed.data.id, lineNo);
    cases.push(parsed.data);
  });
  return cases;
}

/** Reads and parses a JSONL case file (defaults to evals/questions.jsonl). */
export async function loadCases(path: string = DEFAULT_CASES_PATH): Promise<EvalCase[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read eval cases from ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  try {
    return parseCases(text);
  } catch (err) {
    throw new Error(`${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Keeps cases whose id contains `filter` (case-insensitive). No filter keeps all. */
export function filterCases<T extends { id: string }>(cases: readonly T[], filter?: string): T[] {
  const needle = filter?.trim().toLowerCase();
  if (!needle) return [...cases];
  return cases.filter((c) => c.id.toLowerCase().includes(needle));
}

/* -------------------------------------------------------------------------- */
/* Evaluation (deterministic; no LLM judge)                                    */
/* -------------------------------------------------------------------------- */

/** What happened when a case was run. */
export interface Observed {
  /** Names of every tool the agent called, in order (duplicates kept). */
  toolsCalled: string[];
  /** Final answer text. */
  answer: string;
  /** `AgentResult.stopReason` when the run completed. */
  stopReason?: string | undefined;
  /** Set when the run threw (network/model/config failure). */
  error?: string | undefined;
}

export interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

export interface CaseEvaluation {
  passed: boolean;
  checks: Check[];
}

const compile = (p: string): RegExp => new RegExp(p, PATTERN_FLAGS);

/** Applies every assertion in `testCase.expect` to what was observed. Passes only if all checks pass. */
export function evaluateCase(testCase: EvalCase, observed: Observed): CaseEvaluation {
  const checks: Check[] = [];
  const { expect } = testCase;

  if (observed.error !== undefined) {
    checks.push({ name: 'run', passed: false, detail: `run failed: ${observed.error}` });
    return { passed: false, checks };
  }
  if (observed.stopReason === 'limitTurns') {
    checks.push({ name: 'run', passed: false, detail: 'stopped at the MAX_TURNS limit; the answer may be incomplete' });
  }

  if (expect.toolsCalled !== undefined) {
    const hit = expect.toolsCalled.filter((t) => observed.toolsCalled.includes(t));
    checks.push({
      name: 'toolsCalled',
      passed: hit.length > 0,
      detail:
        hit.length > 0
          ? `called ${hit.join(', ')}`
          : `expected at least one of [${expect.toolsCalled.join(', ')}]; called [${observed.toolsCalled.join(', ')}]`,
    });
  }

  for (const p of expect.answerMustMatch ?? []) {
    const ok = compile(p).test(observed.answer);
    checks.push({ name: 'answerMustMatch', passed: ok, detail: ok ? `matched "${p}"` : `no match for "${p}"` });
  }
  for (const p of expect.answerMustNotMatch ?? []) {
    const ok = !compile(p).test(observed.answer);
    checks.push({ name: 'answerMustNotMatch', passed: ok, detail: ok ? `absent: "${p}"` : `forbidden pattern present: "${p}"` });
  }

  if (expect.mustCiteApisIoUrl === true) {
    const ok = APIS_IO_URL_RE.test(observed.answer);
    checks.push({
      name: 'mustCiteApisIoUrl',
      passed: ok,
      detail: ok ? 'cites an apis.io page URL' : 'no https://apis.io/{apis,providers,tags}/<slug> URL in the answer',
    });
  }
  if (expect.notFoundExpected === true) {
    const ok = NOT_FOUND_RE.test(observed.answer);
    checks.push({
      name: 'notFoundExpected',
      passed: ok,
      detail: ok ? 'says "not found in the apis.io catalog"' : 'answer lacks "not found in the apis.io catalog"',
    });
  }
  if (expect.paywallExpected === true) {
    const ok = PAYWALL_RE.test(observed.answer);
    checks.push({
      name: 'paywallExpected',
      passed: ok,
      detail: ok ? 'mentions a paid plan / upgrade' : 'answer does not mention a paid plan / upgrade',
    });
  }

  return { passed: checks.every((c) => c.passed), checks };
}

export interface Summary {
  total: number;
  passed: number;
  failed: number;
}

export function summarizeResults(results: readonly { passed: boolean }[]): Summary {
  const passed = results.filter((r) => r.passed).length;
  return { total: results.length, passed, failed: results.length - passed };
}

/* -------------------------------------------------------------------------- */
/* CLI args                                                                    */
/* -------------------------------------------------------------------------- */

export type RunArgs =
  | { kind: 'help' }
  | { kind: 'run'; filter?: string; concurrency: number }
  | { kind: 'error'; message: string };

export const RUN_HELP_TEXT = `apis-io-agent evals - run the golden question set against the live agent (needs OPENROUTER_API_KEY)

Usage:
  npm run eval -- [--filter <id-substring>] [--concurrency <n>]

Options:
  --filter <text>      only run cases whose id contains <text> (case-insensitive)
  --concurrency <n>    cases to run in parallel, 1-${MAX_CONCURRENCY} (default ${DEFAULT_CONCURRENCY})
  -h, --help           show this help

Exit codes: 0 all cases passed | 1 at least one case failed | 2 usage or configuration error
Results are also written to evals/results/<timestamp>.json (git-ignored).
`;

/** Parses eval-runner arguments (without node/script). Pure; never exits or prints. */
export function parseRunArgs(argv: readonly string[]): RunArgs {
  let filter: string | undefined;
  let concurrency = DEFAULT_CONCURRENCY;

  const takeValue = (arg: string, name: string, next: string | undefined): { value: string; consumed: boolean } | string => {
    if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), consumed: false };
    if (next === undefined || next.startsWith('--')) return `${name} requires a value`;
    return { value: next, consumed: true };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--filter' || arg.startsWith('--filter=')) {
      const v = takeValue(arg, '--filter', argv[i + 1]);
      if (typeof v === 'string') return { kind: 'error', message: v };
      if (v.consumed) i++;
      filter = v.value;
    } else if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const v = takeValue(arg, '--concurrency', argv[i + 1]);
      if (typeof v === 'string') return { kind: 'error', message: v };
      if (v.consumed) i++;
      const n = Number(v.value);
      if (!/^\d+$/.test(v.value) || n < 1 || n > MAX_CONCURRENCY) {
        return { kind: 'error', message: `--concurrency must be an integer between 1 and ${MAX_CONCURRENCY}` };
      }
      concurrency = n;
    } else {
      return { kind: 'error', message: `Unknown argument: ${arg}` };
    }
  }
  return { kind: 'run', ...(filter !== undefined ? { filter } : {}), concurrency };
}
