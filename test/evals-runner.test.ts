import { McpClient, tool } from '@strands-agents/sdk';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';
import type { EvalCase } from '../evals/lib.js';
import {
  formatProgressLine,
  formatReport,
  runCase,
  runPool,
  writeResultsFile,
  type CaseResult,
} from '../evals/runner.js';
import { FakeModel, type ScriptedTurn } from './helpers/fake-model.js';

const config = loadConfig({ OPENROUTER_API_KEY: 'sk-test' });

const echo = tool({
  name: 'echo',
  description: 'Echo text back',
  inputSchema: z.object({ text: z.string() }),
  callback: ({ text }) => ({ echoed: text }),
});

function offlineMcp(): McpClient {
  const client = new McpClient({ url: 'http://127.0.0.1:1/mcp' });
  vi.spyOn(client, 'listTools').mockResolvedValue([]);
  vi.spyOn(client, 'disconnect').mockResolvedValue();
  return client;
}

const deps = (turns: ScriptedTurn[]) => () => ({ model: new FakeModel(turns), mcpClient: offlineMcp(), extraTools: [echo] });

const testCase = (expect: EvalCase['expect']): EvalCase => ({ id: 'c', question: 'Which APIs does Stripe publish?', expect });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runCase', () => {
  it('records tools called and the final answer, and passes when assertions hold', async () => {
    const r = await runCase(
      config,
      testCase({ toolsCalled: ['echo'], answerMustMatch: ['stripe'], mustCiteApisIoUrl: true }),
      { makeDeps: deps([{ toolUse: { name: 'echo', input: { text: 'x' } } }, { text: 'Stripe: https://apis.io/providers/stripe/' }]) },
    );
    expect(r.toolsCalled).toEqual(['echo']);
    expect(r.answer).toBe('Stripe: https://apis.io/providers/stripe/');
    expect(r.stopReason).toBe('endTurn');
    expect(r.passed).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('fails (without throwing) when an assertion does not hold', async () => {
    const r = await runCase(config, testCase({ toolsCalled: ['get_api'] }), { makeDeps: deps([{ text: 'from memory' }]) });
    expect(r.passed).toBe(false);
    expect(r.checks.find((c) => c.name === 'toolsCalled')?.passed).toBe(false);
  });

  it('uses a FRESH agent per case (no memory carried over)', async () => {
    const model1 = new FakeModel([{ text: 'one' }]);
    const model2 = new FakeModel([{ text: 'two' }]);
    await runCase(config, testCase({}), { makeDeps: () => ({ model: model1, mcpClient: offlineMcp() }) });
    await runCase(config, testCase({}), { makeDeps: () => ({ model: model2, mcpClient: offlineMcp() }) });
    // the second model only ever saw its own single user message
    expect(model2.calls[0]?.messages).toHaveLength(1);
  });

  it('turns a thrown model error into a failed result instead of rejecting', async () => {
    const boom = new FakeModel([{ text: 'x' }]);
    vi.spyOn(boom, 'stream').mockImplementation(() => {
      throw new Error('model exploded');
    });
    const r = await runCase(config, testCase({}), { makeDeps: () => ({ model: boom, mcpClient: offlineMcp() }) });
    expect(r.passed).toBe(false);
    expect(r.error).toContain('model exploded');
    expect(r.checks[0]).toMatchObject({ name: 'run', passed: false });
  });

  it('disconnects the MCP client after each case', async () => {
    const mcp = offlineMcp();
    await runCase(config, testCase({}), { makeDeps: () => ({ model: new FakeModel([{ text: 'x' }]), mcpClient: mcp }) });
    expect(mcp.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('runPool', () => {
  it('keeps input order and never exceeds the concurrency limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await runPool([30, 5, 20, 1, 10], 2, async (ms, i) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight--;
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it('handles empty input and concurrency larger than the item count', async () => {
    expect(await runPool([], 3, () => Promise.resolve(1))).toEqual([]);
    expect(await runPool([1], 8, (x) => Promise.resolve(x * 2))).toEqual([2]);
  });
});

describe('reporting', () => {
  const pass: CaseResult = { id: 'a-case', question: 'q', passed: true, checks: [], toolsCalled: ['get_api'], answer: 'x', durationMs: 1500 };
  const fail: CaseResult = {
    id: 'b-case',
    question: 'q',
    passed: false,
    checks: [{ name: 'toolsCalled', passed: false, detail: 'expected at least one of [get_api]; called []' }],
    toolsCalled: [],
    answer: 'y',
    durationMs: 2500,
  };

  it('formats progress lines', () => {
    expect(formatProgressLine(pass)).toBe('PASS  a-case (1.5s)');
    expect(formatProgressLine(fail)).toBe('FAIL  b-case (2.5s)');
  });

  it('formats a report with failure details and a summary', () => {
    const text = formatReport([pass, fail]);
    expect(text).toContain('PASS  a-case');
    expect(text).toContain('FAIL  b-case');
    expect(text).toContain('- toolsCalled: expected at least one of [get_api]; called []');
    expect(text).toContain('Summary: 1 passed, 1 failed, 2 total');
  });

  it('writes results JSON into the target directory without any secrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'evals-results-'));
    try {
      const path = await writeResultsFile(join(dir, 'nested'), {
        startedAt: '2026-12-20T12:00:00.000Z',
        finishedAt: '2026-12-20T12:01:00.000Z',
        concurrency: 2,
        config: { provider: 'openrouter', modelId: 'm', mcpUrl: 'https://apis.io/mcp/discover', maxTurns: 12 },
        summary: { total: 2, passed: 1, failed: 1 },
        results: [pass, fail],
      });
      expect(path).toMatch(/2026-12-20T12-00-00-000Z\.json$/);
      const text = await readFile(path, 'utf8');
      expect(JSON.parse(text).summary).toEqual({ total: 2, passed: 1, failed: 1 });
      expect(text).not.toContain('sk-test');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
