# apis-io-agent

A Strands Agents (TypeScript) agent that answers questions about the APIs catalogued on apis.io, grounded in live catalog data.

**Status:** work in progress. A fuller README will follow.

## Prerequisites

- Node.js 22 (see `.nvmrc`)
- `OPENROUTER_API_KEY` environment variable (set it yourself; never commit it)

## Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `npm run build` | `tsc -p tsconfig.build.json` | Compile `src/` to `dist/` |
| `npm run lint` | `eslint .` | Lint |
| `npm run typecheck` | `tsc --noEmit` | Type-check src, tests and evals |
| `npm test` | `vitest run` | Unit tests (`test/`, excludes smoke) |
| `npm start` | `tsx src/cli.ts` | Run the agent CLI |
| `npm run eval` | `tsx evals/run.ts` | Run the evals |
| `npm run smoke` | `vitest run --config vitest.smoke.config.ts` | Live-network smoke tests (`test/smoke/`) |
