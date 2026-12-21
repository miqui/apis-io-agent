import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgent, streamAnswer, type AgentDeps } from '../src/agent.js';
import type { AppConfig } from '../src/config.js';
import { evaluateCase, summarizeResults, type Check, type EvalCase, type Summary } from './lib.js';

/** Per-case wall-clock cap, so one hung model/MCP call cannot stall the whole run. */
export const DEFAULT_CASE_TIMEOUT_MS = 180_000;

export interface CaseResult {
  id: string;
  question: string;
  passed: boolean;
  checks: Check[];
  toolsCalled: string[];
  answer: string;
  stopReason?: string;
  error?: string;
  durationMs: number;
  totalTokens?: number;
}

export interface RunCaseOptions {
  /** Test seam: supply a fake model / MCP client. Called once per case (each case gets a FRESH agent). */
  makeDeps?: () => AgentDeps;
  timeoutMs?: number;
}

/** Runs one case on a brand-new agent (no memory shared between cases) and applies its assertions. Never throws. */
export async function runCase(config: AppConfig, testCase: EvalCase, opts: RunCaseOptions = {}): Promise<CaseResult> {
  const started = Date.now();
  const toolsCalled: string[] = [];
  let streamed = '';
  let resultText: string | undefined;
  let stopReason: string | undefined;
  let error: string | undefined;
  let totalTokens: number | undefined;

  const handle = createAgent(config, opts.makeDeps?.() ?? {});
  try {
    const result = await streamAnswer(handle, testCase.question, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_CASE_TIMEOUT_MS),
      onText: (t) => {
        streamed += t;
      },
      onToolCall: (name) => {
        toolsCalled.push(name);
      },
    });
    resultText = result.toString();
    stopReason = result.stopReason;
    totalTokens = result.metrics?.accumulatedUsage.totalTokens;
    if (stopReason === 'cancelled') error = `timed out after ${(opts.timeoutMs ?? DEFAULT_CASE_TIMEOUT_MS) / 1000}s`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    await handle.close().catch(() => undefined);
  }

  const answer = resultText || streamed; // final message text; fall back to whatever was streamed
  const evaluation = evaluateCase(testCase, { toolsCalled, answer, stopReason, error });
  return {
    id: testCase.id,
    question: testCase.question,
    passed: evaluation.passed,
    checks: evaluation.checks,
    toolsCalled,
    answer,
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(error !== undefined ? { error } : {}),
    durationMs: Date.now() - started,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/** Maps `items` through `worker` with at most `concurrency` in flight; results keep input order. */
export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, lane));
  return results;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** One progress line, printed as each case finishes. */
export function formatProgressLine(r: CaseResult): string {
  return `${r.passed ? 'PASS' : 'FAIL'}  ${r.id} (${seconds(r.durationMs)})`;
}

/** Plain-text report: one line per case (failures list their failed checks), then the summary. */
export function formatReport(results: readonly CaseResult[]): string {
  const width = Math.max(4, ...results.map((r) => r.id.length));
  const lines = ['Results:'];
  for (const r of results) {
    const tools = r.toolsCalled.length > 0 ? r.toolsCalled.join(', ') : '(no tools)';
    lines.push(`  ${r.passed ? 'PASS' : 'FAIL'}  ${r.id.padEnd(width)}  ${seconds(r.durationMs).padStart(6)}  ${tools}`);
    if (!r.passed) {
      for (const c of r.checks.filter((x) => !x.passed)) lines.push(`        - ${c.name}: ${c.detail}`);
    }
  }
  const s = summarizeResults(results);
  lines.push('', `Summary: ${s.passed} passed, ${s.failed} failed, ${s.total} total`);
  return lines.join('\n');
}

export interface ResultsFile {
  startedAt: string;
  finishedAt: string;
  filter?: string;
  concurrency: number;
  /** Non-secret run settings. The API key is never written. */
  config: { provider: string; modelId: string; mcpUrl: string; maxTurns: number; temperature?: number };
  summary: Summary;
  results: CaseResult[];
}

/** Writes `<dir>/<timestamp>.json` (creating `dir`) and returns the path. */
export async function writeResultsFile(dir: string, file: ResultsFile): Promise<string> {
  await mkdir(dir, { recursive: true });
  const stamp = file.startedAt.replace(/[:.]/g, '-');
  const path = join(dir, `${stamp}.json`);
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  return path;
}
