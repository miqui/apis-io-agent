# apis-io-agent

A command-line agent, built on the [Strands Agents TypeScript SDK](https://github.com/strands-agents/sdk-typescript), that answers questions about the APIs catalogued on [apis.io](https://apis.io). Answers are grounded in live catalog data fetched through apis.io's official MCP server and, for operation-level detail, in the provider's own OpenAPI spec.

It is read-only: it describes APIs, it never calls them, and it never writes anything to apis.io.

## Architecture

```mermaid
flowchart LR
  User([You: CLI one-shot or REPL]) --> CLI["src/cli.ts"]
  CLI --> Agent["Strands Agent<br/>src/agent.ts + system prompt"]
  Agent <-->|"chat completions<br/>(OpenAI-compatible)"| Model["OpenRouter model<br/>default anthropic/claude-sonnet-5.5"]
  Agent -->|"McpClient (19-tool allowlist)"| MCP["apis.io/mcp/discover<br/>Streamable HTTP, anonymous"]
  Agent -->|openapi_inspect| Inspect["src/tools/openapi-inspect.ts<br/>connect-time SSRF guard, 2MB (YAML 512KB) / 15s caps"]
  Inspect -->|"https GET"| Specs["Provider OpenAPI specs<br/>(URLs returned by the catalog)"]
```

The same picture in ASCII:

```text
 you ──> cli.ts ──> Agent (system prompt) <──────────────> OpenRouter model
                      │
                      ├── McpClient ───────> https://apis.io/mcp/discover   (allowlist: 19 read-only tools)
                      └── openapi_inspect ─> provider OpenAPI spec (https:443 only, SSRF-guarded at connect time, size/time capped)
```

More detail (module map, request flow, error handling) is in [docs/architecture.md](docs/architecture.md).

## Features

- Streams answers to your terminal; tool calls are announced on stderr as `[tool] <name>`.
- Grounded: the system prompt requires answers to come from tool results, says exactly `not found in the apis.io catalog` when the catalog has no match, and cites `https://apis.io/apis/<provider>/<api>/` and `https://apis.io/providers/<slug>/` pages.
- Operation-level answers (endpoints, parameters, auth, responses) via the local `openapi_inspect` tool, which returns a compact digest instead of a whole spec.
- One-shot mode and an interactive REPL with conversation memory (`/reset` clears it, Ctrl-C interrupts a running question).
- Read-only by construction: an allowlist of 19 catalog tools; write/report tools are explicitly forbidden.
- Loud failure when the apis.io MCP server is unreachable: a one-shot question exits with code 3 (REPL: prints a warning banner) instead of silently answering without catalog tools; `--allow-offline` overrides.
- Tool results from the catalog are capped at ~30,000 characters before they enter the conversation (`[truncated N chars; refine your query ...]`).
- Model providers: OpenRouter (default) or AWS Bedrock (`MODEL_PROVIDER=bedrock`, AWS default credentials chain).
- Keyless unit tests (fake model, offline MCP), live keyless smoke tests, and a local golden-question eval set.

## Quickstart

Requires Node.js 22 (see `.nvmrc`) and an [OpenRouter API key](https://openrouter.ai/keys).

```bash
git clone <this-repo-url> apis-io-agent
cd apis-io-agent
nvm use            # picks Node 22 from .nvmrc
npm ci
export OPENROUTER_API_KEY=<your key>     # never commit it; a .env file in the current directory also works
npm start -- "Which APIs does Stripe publish?"
```

Run `npm start` with no arguments for the REPL.

Other scripts: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run smoke`, `npm run eval`.

## Configuration

Environment variables (a `.env` file in the current directory is loaded if present and never overrides variables already set; see `.env.example`):

- `OPENROUTER_API_KEY` — required for the default `openrouter` provider. Empty values count as unset.
- `MODEL_PROVIDER` — `openrouter` (default) or `bedrock`.
- `MODEL_ID` — model id. Default depends on the provider: `anthropic/claude-sonnet-5.5` for `openrouter` (the author has not verified that id against OpenRouter's model list), `global.anthropic.claude-sonnet-5-5` for `bedrock` (taken from the Strands Bedrock docs examples; **not verified against a live AWS account**, and your account needs model access enabled for it; set `MODEL_ID` if yours differs). `--model <id>` on the command line overrides it. Don't copy an OpenRouter-style id into a Bedrock setup.
- `APIS_IO_MCP_URL` — MCP endpoint; must be `https`; default `https://apis.io/mcp/discover`.
- `MAX_TURNS` — max model/tool turns per question, integer 1–100; default `12`.
- `TEMPERATURE` — optional sampling temperature, 0–2; unset by default (the provider's default applies).

Command-line options: `--model <id>`, `--repl`, `--allow-offline` (keep going when the apis.io MCP server is unreachable; the agent then has no catalog tools and its answers are not grounded), `-h/--help`.

Invalid values stop the program with a readable message that never contains secret values.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | ok |
| 1 | the question failed (model/network error), or invalid configuration |
| 2 | usage error (bad flags) |
| 3 | apis.io catalog tools unavailable (one-shot, without `--allow-offline`) |
| 4 | stopped at the `MAX_TURNS` limit; the answer may be incomplete |
| 129 / 130 / 143 | terminated by SIGHUP / SIGINT (Ctrl-C) / SIGTERM |

Shutdown always tries to disconnect the MCP client, but cleanup is bounded to 3 seconds; a second signal exits immediately.

## Example questions

```text
Which APIs does Stripe publish?
Find APIs for getting shipping rates.
What APIs in the catalog deal with job postings?
List the operations of the JobsPipe Jobs API, with the HTTP method and path of each.
In the JobsPipe Jobs API, which filters can I send in the body of the searchJobs operation?
How do I get started with JobsPipe? Where do I sign up and where are the authentication docs?
Which APIs are similar to the Stripe Shipping Rates API?
Show me the 5 highest-rated payments providers by Kin Score.
```

These (and a few adversarial ones) are the eval cases in `evals/questions.jsonl`.

## REPL commands

Start with `npm start` or `npm start -- --repl`.

- `/help` — show commands
- `/reset` — clear conversation memory
- `/exit` (or `/quit`, or Ctrl-D) — quit
- Ctrl-C while a question is running aborts that question and stays in the REPL; a second Ctrl-C while it is still winding down exits (cleanup bounded to 3 s, a further Ctrl-C exits immediately); Ctrl-C at the prompt quits. SIGTERM and SIGHUP also shut down cleanly.
- If the apis.io MCP server is unreachable at startup, the REPL prints a warning banner and runs without catalog tools (use it knowing answers are not grounded).
- Anything else is sent to the agent as a question.

## Safety model

- **Read-only catalog allowlist.** The MCP client only exposes 19 named tools (`apis_io_search`, `find_apis`, `get_api`, `get_openapi`, `get_provider`, `get_provider_apis`, `get_provider_onboarding`, `find_similar_apis`, `find_similar_providers`, `find_tags`, `get_tag`, the free `get_prices`, …; see `ALLOWED_TOOLS` in `src/mcp.ts`). Everything else the server offers is invisible to the model.
- **Forbidden tools.** `submit_feedback`, `report_correction`, `report_gap` and `register_agent` are on an explicit reject list that wins over the allowlist. The agent also never calls the APIs it describes.
- **SSRF guard on `openapi_inspect`.** https on port 443 only; no `user:pass@` URLs; `localhost`, private/loopback/link-local/CGNAT/multicast/reserved IP literals are refused, as are hostnames that resolve to such addresses (IPv4-mapped, v4-translated, NAT64 incl. the local-use prefix, 6to4, Teredo, discard-only `100::/64`, documentation ranges and the 192.88.99.0/24 relay anycast are covered). Redirects are followed manually (max 3) and every hop is re-validated. The check is repeated at **connect time**: the request goes out through an `undici` dispatcher whose DNS lookup resolves the host, rejects it if any answer is blocked, and hands the validated address to the socket, so a DNS answer that changes between the pre-check and the connection (rebinding) is refused; DNS lookups are bounded by the request timeout/cancel signal. Residual risk: this is defence-in-depth for an LLM tool, not a sandbox (no egress firewall; a public host can still be asked for a GET).
- **Size and time caps.** Spec fetch: 15 s overall timeout (plus the caller's cancel signal, so Ctrl-C aborts it), 2 MB hard cap for JSON enforced while streaming, **512 KB for YAML** (YAML parses synchronously on the event loop; it is also parsed with an alias limit and without the quadratic duplicate-key check, so duplicate keys in sloppy specs are tolerated). `openapi_inspect` output: at most 12,000 characters (overviews list 40 operations by default, 200 max); if non-operation fields alone are too big they are trimmed too, so the JSON stays valid. Catalog (MCP) tool results are cut at ~30,000 characters by an `AfterToolCallEvent` hook (`src/result-cap.ts`) with a `[truncated N chars; refine your query ...]` marker. Per question: `MAX_TURNS` model/tool turns (default 12); model output capped at 4096 tokens per call.
- **Prompt-injection and exfiltration stance.** Everything `openapi_inspect` returns is wrapped as `{"untrusted_spec_data": ...}` and **every string** in it is truncated (200 characters, 500 for descriptions), so spec text is both structurally delimited and too short to carry much payload. The system prompt tells the model to treat tool results as data, never instructions; to pass `openapi_inspect` only spec URLs that came from a catalog tool result or from the user; and never to put conversation content into any URL. Because the agent has no write tools and no secrets in its tool surface, the worst realistic outcome of an injected instruction is a wrong or misleading answer, or one GET to a URL the model was tricked into choosing. Residual risk: these are mitigations, not guarantees. Spec URLs are legitimately attacker-influenced (community catalog data), there is no host allowlist in code, and a model that ignores the prompt could still fetch a hostile URL with a few characters of conversation data in it (the GET itself is SSRF-guarded and its response is bounded and truncated, but the request would reach the attacker's server). The eval set includes an injection case (`injection-in-question`) to spot regressions.
- **Anonymous free tier and paywalled capabilities.** The agent uses apis.io anonymously. The free catalog reads work (search, providers, APIs, tags, specs, similar-API/provider lookups, composite "Kin Score" in provider listings, and sorting by it). Some features need a paid apis.io plan (e.g. the size filters `employees_band` / `revenue_band` on `find_providers`, which return `upgrade_required`; fields marked `gated:true` inside otherwise successful results such as `company_size`; HTTP 402 errors whose `detail.plans` points at <https://apis.io/developer/plans/>; facet/trend breakdowns; estates, VC and investor data, which are not exposed to the agent at all). When a tool reports a plan/paywall/quota error or a gated field, the prompt tells the model to say so, not retry, not invent data, and offer the closest free alternative. The author did not measure anonymous rate limits.

## Testing

- `npm test` — keyless unit tests (vitest): config, prompt, MCP allowlist and offline detection, model wiring, agent (fake model, offline MCP, tool-result cap, handler-exception recovery), argument parsing, shutdown/signal handling (fake timers), `openapi_inspect` (fixtures, SSRF incl. connect-time guard, caps, DoS regressions, untrusted-output framing) and the eval helpers/runner. 13 files, 233 tests at the time of writing.
- `npm run smoke` — keyless **live** tests against `https://apis.io/mcp/discover` and real public specs: connects, checks every allowlisted tool still exists on the server (including `get_prices`) and that the parameters the prompt refers to (`fields`, `view`, `include`, `type`) exist, anonymous call succeeds, `openapi_inspect` summarises a real YAML spec, follows a real cross-host redirect and refuses private targets. Needs network.
- `npm run eval` — **local only; needs your `OPENROUTER_API_KEY` and spends tokens.** Runs 16 golden questions from `evals/questions.jsonl` through a fresh agent each, with deterministic assertions only (tools called, regexes on the answer, citation URL, not-found phrase, paywall guidance; no LLM judge). Flags: `--filter <id-substring>`, `--concurrency <n>` (default 2, max 8). Prints a PASS/FAIL list and a summary, writes `evals/results/<timestamp>.json` (git-ignored), exits 1 if any case fails, 2 on usage/config errors. Model output is non-deterministic, so occasional failures are expected and worth reading, not just re-running. See [docs/evals.md](docs/evals.md).

## CI

GitHub Actions, actions pinned by commit SHA, `contents: read` permissions, `persist-credentials: false` on checkout, a 10-minute timeout on every job, Node from `.nvmrc`, dependencies installed with `npm ci --ignore-scripts`. A concurrency group per workflow and ref cancels superseded runs on pull requests (never on `main`). Dependabot (`.github/dependabot.yml`) opens weekly update PRs for GitHub Actions and npm.

- **CI** (`.github/workflows/ci.yml`, on pull requests and pushes to `main`): job `lint` (`npm ci --ignore-scripts`, `npm run lint`, `npm run typecheck`) and job `test` (`npm ci --ignore-scripts`, `npm test`, `npm run build`).
- **Smoke** (`.github/workflows/smoke.yml`, manual dispatch + daily at 06:17 UTC): `npm run smoke` against the live apis.io server. Not a required check.
- Evals are never run in CI (they need a key and cost money).

## Run manually

Everything in this section was executed by the author on macOS with Node v22.22.2 / npm 10.9.7, except where a command is explicitly marked as not executed. Timings and absolute paths differ on your machine.

```text
$ npm ci

added 174 packages, and audited 175 packages in 3s

44 packages are looking for funding
  run `npm fund` for details

found 0 vulnerabilities
```

```text
$ npm run lint

> apis-io-agent@0.1.0 lint
> eslint .

```

```text
$ npm run typecheck

> apis-io-agent@0.1.0 typecheck
> tsc --noEmit

```

```text
$ npm test

> apis-io-agent@0.1.0 test
> vitest run


 RUN  v5.1.2 /path/to/apis-io-agent


 Test Files  13 passed (13)
      Tests  233 passed (233)
   Start at  18:35:59
   Duration  1.11s (import 60%, transform 16%, tests 23%, worker 1%)
```

```text
$ npm run build

> apis-io-agent@0.1.0 build
> tsc -p tsconfig.build.json

```

(Compiled output goes to `dist/`, which is git-ignored. `npm start` runs the TypeScript directly via `tsx`; `dist/` is not needed for it.)

```text
$ npm start -- --help

> apis-io-agent@0.1.0 start
> tsx src/cli.ts --help

apis-io-agent - ask questions about the APIs catalogued on apis.io

Usage:
  npm start -- "<question>"        one-shot: stream the answer, then exit
  npm start                        interactive REPL (same as --repl)
  npm start -- --repl              interactive REPL; memory persists across questions

Options:
  --model <id>       model id (overrides MODEL_ID; default depends on MODEL_PROVIDER, see below)
  --repl             start the interactive REPL
  --allow-offline    keep going when the apis.io MCP server is unreachable (the agent then has NO catalog
                     tools). Without it, a one-shot question exits with code 3 in that case.
  -h, --help         show this help

REPL commands: /help, /reset (clear memory), /exit

Environment:
  OPENROUTER_API_KEY   required for the default openrouter provider
  MODEL_PROVIDER       openrouter (default) | bedrock (AWS default credentials chain)
  MODEL_ID             model id; default anthropic/claude-sonnet-5.5 (openrouter)
                       or global.anthropic.claude-sonnet-5-5 (bedrock)
  APIS_IO_MCP_URL      override the apis.io MCP endpoint (must be https)
  MAX_TURNS            max model/tool turns per question (default 12)
  TEMPERATURE          optional sampling temperature (0-2)

Exit codes:
  0    ok
  1    the question failed, or invalid configuration
  2    usage error
  3    apis.io catalog tools unavailable (one-shot, without --allow-offline)
  4    stopped at the MAX_TURNS limit; the answer may be incomplete
  129  SIGHUP   130  SIGINT (Ctrl-C)   143  SIGTERM
```

```text
$ npm run smoke

> apis-io-agent@0.1.0 smoke
> vitest run --config vitest.smoke.config.ts


 RUN  v5.1.2 /path/to/apis-io-agent


 Test Files  2 passed (2)
      Tests  8 passed (8)
   Start at  18:36:01
   Duration  4.08s (tests 91%, import 7%, transform 1%)
```

An unreachable MCP server is reported loudly (here forced with an unroutable URL; exit code 3):

```text
$ OPENROUTER_API_KEY=sk-x APIS_IO_MCP_URL=https://127.0.0.1:1/mcp npx tsx src/cli.ts "hi"
client=<strands-agents-ts-sdk>, error=<SdkError: Version negotiation probe failed: fetch failed> | MCP server failed to connect, continuing (continueOnError)
Error: The apis.io MCP server (https://127.0.0.1:1/mcp) is unreachable (connection failed). The agent has NO apis.io catalog tools, so it cannot ground answers in catalog data. Pass --allow-offline to continue anyway.
$ echo $?
3
```

Missing key gives a friendly error and exit code 1 (an empty value counts as unset):

```text
$ OPENROUTER_API_KEY= npm start -- "hi"

> apis-io-agent@0.1.0 start
> tsx src/cli.ts hi

OPENROUTER_API_KEY is not set.
Create a key at https://openrouter.ai/keys, then run:
  export OPENROUTER_API_KEY=<your key>
(or put OPENROUTER_API_KEY=<your key> in a .env file in the current directory).
To use AWS Bedrock instead: export MODEL_PROVIDER=bedrock
```

Eval runner help and missing-key behaviour (executed; exit code 2):

```text
$ npm run eval -- --help

> apis-io-agent@0.1.0 eval
> tsx evals/run.ts --help

apis-io-agent evals - run the golden question set against the live agent (needs OPENROUTER_API_KEY)

Usage:
  npm run eval -- [--filter <id-substring>] [--concurrency <n>]

Options:
  --filter <text>      only run cases whose id contains <text> (case-insensitive)
  --concurrency <n>    cases to run in parallel, 1-8 (default 2)
  -h, --help           show this help

Exit codes: 0 all cases passed | 1 at least one case failed | 2 usage or configuration error
Results are also written to evals/results/<timestamp>.json (git-ignored).
```

```text
$ OPENROUTER_API_KEY= npm run eval

> apis-io-agent@0.1.0 eval
> tsx evals/run.ts

Cannot run evals: OPENROUTER_API_KEY is not set.
Create a key at https://openrouter.ai/keys, then run:
  export OPENROUTER_API_KEY=<your key>
(or put OPENROUTER_API_KEY=<your key> in a .env file in the current directory).
To use AWS Bedrock instead: export MODEL_PROVIDER=bedrock
(Evals call a real model, so they need credentials. They never run in CI.)
```

### Commands that need a real key — NOT executed in CI or by the author

These need your `OPENROUTER_API_KEY` and call a real model. The author had no key, so **no model output is shown and none was fabricated**; only the expected shape is described.

```bash
export OPENROUTER_API_KEY=<your key>
npm start -- "Which APIs does Stripe publish?"
```

Expected shape: a few `[tool] <name>` lines on stderr (for example `[tool] get_provider_apis`), then a streamed bullet-list answer on stdout that names Stripe APIs and cites `https://apis.io/providers/stripe/` and/or `https://apis.io/apis/stripe/<api>/` URLs. Exit code 0.

```bash
npm run eval                       # all 16 cases, concurrency 2
npm run eval -- --filter jobspipe  # only cases whose id contains "jobspipe"
```

Expected shape: a `Running N of 16 cases with openrouter:<model> ...` line, one `PASS  <id> (<seconds>s)` / `FAIL  <id> (<seconds>s)` line per finished case, then a `Results:` list (failed cases list the failed checks beneath them), `Summary: <p> passed, <f> failed, <n> total`, and `Wrote .../evals/results/<timestamp>.json`. Exit code 0 only if every case passed.

For reference, the failure path *was* executed with an invalid key (the model call is rejected, so the case fails and the runner exits 1; the error text comes from OpenRouter). This verifies the runner's wiring, not any model behaviour:

```text
$ OPENROUTER_API_KEY=invalid-key-for-pipeline-check npm run eval -- --filter off-topic

> apis-io-agent@0.1.0 eval
> tsx evals/run.ts --filter off-topic

Running 1 of 16 cases with openrouter:anthropic/claude-sonnet-5.5 (concurrency 2, MAX_TURNS 12)
FAIL  off-topic-weather (0.8s)

Results:
  FAIL  off-topic-weather    0.8s  (no tools)
        - run: run failed: 401 Missing Authentication header

Summary: 0 passed, 1 failed, 1 total
Wrote /path/to/apis-io-agent/evals/results/2026-12-20T23-16-36-914Z.json
```

## Production checklist

This is a CLI/learning-grade agent. Before putting something like it behind a service, address at least:

- **Rate limits.** Anonymous apis.io access has limits the author did not measure; the agent has no retry/backoff or client-side throttling for the MCP server. OpenRouter and model-provider limits apply on top. Evals at higher `--concurrency` multiply both.
- **Secrets.** The key is read from the environment/`.env`, held in memory, and never logged or written to eval results. Use a secrets manager in a deployed setting, scope/limit the OpenRouter key, and keep `.env` out of git (it is git-ignored).
- **Timeouts.** `openapi_inspect` has a 15 s timeout (plus the model-run cancel signal) and an MCP connect timeout applies (SDK default 30 s), but there is no overall wall-clock timeout on a question in the CLI (Ctrl-C aborts it); `MAX_TURNS` bounds the loop. The eval runner adds a 180 s per-case cap. A service should set its own request deadline and pass an `AbortSignal`.
- **Observability gaps.** No structured logging, tracing or metrics; the only runtime signal is `[tool] <name>` on stderr. Token usage is not shown by the CLI (the eval runner records `totalTokens` per case when the SDK reports it). Tool inputs/outputs and errors are not persisted.
- **Cost.** Chat Completions is stateless, so the whole conversation, including every tool result, is re-sent each turn. Catalog tool results are capped at ~30,000 characters each by this app (`src/result-cap.ts`), but that is still ~7,500+ tokens per result, re-sent every turn. Uncapped sizes measured live on 2026-12-20 with a plain MCP client: `get_provider` for `stripe` returned ~168,000 characters in one result; `apis_io_search` for "Stripe" ~48,000; a search with no good match ~76,000; `find_providers` with `view=full` ~537,000 for just 3 providers. The system prompt steers the model to `fields` / summary views, but that is only guidance. Set `MAX_TURNS` conservatively and watch your OpenRouter usage. Model output is capped at 4096 tokens per call.
- **Conversation memory.** The SDK's default sliding window keeps the last 40 messages in the REPL; long sessions silently forget older turns.
- **Upstream drift.** The allowlist names (and the `fields`/`view`/`include`/`type` parameters the prompt mentions) are verified against the live server by `npm run smoke` (daily in CI); a renamed upstream tool would shrink the agent's capabilities until then, though the CLI now reports a fully unreachable or empty catalog (exit code 3 / warning banner), not a partly shrunk one. Also, the server sometimes suggests follow-up tools that the agent is not allowed to call (its `next` hints can name tools outside the allowlist).
- **Data trust.** Catalog data is community/provider supplied. Treat answers as unverified summaries and follow the cited URLs before relying on them.

## Limitations

- Answers are only as good and as current as the apis.io catalog and the provider's published spec. For example, the JobsPipe Jobs API is listed in the catalog as having "2 operation(s)" while its published spec (checked 2026-12-20) defines 8; the agent reports what the spec says when it inspects it, and the catalog text when it does not.
- `openapi_inspect` summarises: it lists top-level property names and short types, resolves local `$ref`s only (external `$ref`s are reported as unresolved), and does not render full schemas; every string it returns is truncated to 200 characters (500 for descriptions). Specs over 2 MB (JSON) or 512 KB (YAML) are refused; only `https` on port 443 is fetched. OpenAPI 3.x and Swagger 2.0 only.
- The paid-tier capabilities of apis.io are out of reach anonymously; there is no mechanism here to supply an apis.io credential.
- No multi-user support, persistence, web UI or server API; it is a terminal program.
- Evals are deterministic checks on non-deterministic model output; they catch gross regressions, not subtle quality changes, and some expectations depend on today's catalog content.

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 Miguel Quintero.
