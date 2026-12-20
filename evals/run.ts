import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, type AppConfig } from '../src/config.js';
import { DEFAULT_CASES_PATH, filterCases, loadCases, parseRunArgs, RUN_HELP_TEXT, summarizeResults } from './lib.js';
import { formatProgressLine, formatReport, runCase, runPool, writeResultsFile } from './runner.js';

const RESULTS_DIR = fileURLToPath(new URL('./results/', import.meta.url));

async function main(): Promise<number> {
  try {
    process.loadEnvFile(); // optional .env in cwd; never overrides variables already set
  } catch {
    /* no .env file: fine */
  }

  const args = parseRunArgs(process.argv.slice(2));
  if (args.kind === 'help') {
    process.stdout.write(RUN_HELP_TEXT);
    return 0;
  }
  if (args.kind === 'error') {
    process.stderr.write(`${args.message}\nRun with --help for usage.\n`);
    return 2;
  }

  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Cannot run evals: ${err.message}\n(Evals call a real model, so they need credentials. They never run in CI.)\n`);
      return 2;
    }
    throw err;
  }

  const all = await loadCases(DEFAULT_CASES_PATH);
  const cases = filterCases(all, args.filter);
  if (cases.length === 0) {
    process.stderr.write(`No eval cases match --filter ${JSON.stringify(args.filter ?? '')} (of ${all.length}).\n`);
    return 2;
  }

  process.stdout.write(
    `Running ${cases.length} of ${all.length} cases with ${config.provider}:${config.modelId} (concurrency ${args.concurrency}, MAX_TURNS ${config.maxTurns})\n`,
  );
  const startedAt = new Date().toISOString();
  const results = await runPool(cases, args.concurrency, async (c) => {
    const r = await runCase(config, c);
    process.stdout.write(`${formatProgressLine(r)}\n`);
    return r;
  });
  const finishedAt = new Date().toISOString();

  process.stdout.write(`\n${formatReport(results)}\n`);
  const path = await writeResultsFile(RESULTS_DIR, {
    startedAt,
    finishedAt,
    ...(args.filter !== undefined ? { filter: args.filter } : {}),
    concurrency: args.concurrency,
    config: {
      provider: config.provider,
      modelId: config.modelId,
      mcpUrl: config.mcpUrl,
      maxTurns: config.maxTurns,
      ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    },
    summary: summarizeResults(results),
    results,
  });
  process.stdout.write(`Wrote ${path}\n`);
  return results.every((r) => r.passed) ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
