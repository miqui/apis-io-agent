# Architecture

`apis-io-agent` is a small Strands Agents (TypeScript) application: one agent, one remote tool server (apis.io MCP), one local tool (`openapi_inspect`), one model. Everything is wired in `src/agent.ts`; there is no framework beyond the SDK.

## Component view

```mermaid
flowchart TB
  subgraph local["Your machine (Node 22)"]
    CLI["cli.ts<br/>args, REPL, signals, exit codes"]
    SHUT["shutdown.ts<br/>bounded close, SIGINT/SIGTERM/SIGHUP"]
    CAP["result-cap.ts<br/>30K-char tool-result cap"]
    CFG["config.ts<br/>zod env validation, ConfigError"]
    AGENT["agent.ts<br/>createAgent / streamAnswer / resetMemory"]
    PROMPT["prompt.ts<br/>SYSTEM_PROMPT"]
    MODELF["model.ts<br/>OpenAIModel(api: chat) -> OpenRouter"]
    MCPF["mcp.ts<br/>McpClient + ALLOWED / FORBIDDEN tools"]
    INSPECT["tools/openapi-inspect.ts<br/>fetchSpec, summarizeSpec, describeOperation"]
    SDK["@strands-agents/sdk Agent<br/>tool loop, memory, streaming events"]
  end
  CLI --> CFG
  CLI --> AGENT
  CLI --> SHUT
  AGENT --> CAP
  AGENT --> SDK
  AGENT --> PROMPT
  AGENT --> MODELF
  AGENT --> MCPF
  AGENT --> INSPECT
  SDK <--> OR["OpenRouter<br/>https://openrouter.ai/api/v1"]
  MCPF --> APIS["https://apis.io/mcp/discover<br/>Streamable HTTP MCP, anonymous"]
  INSPECT --> SPEC["Provider-hosted OpenAPI documents<br/>(https, public hosts only)"]
```

## Modules

- `src/cli.ts` — entry point. Loads an optional `.env` (`process.loadEnvFile`, never overriding real env vars), parses arguments, builds the agent, connects and checks that catalog tools are available (`handle.ensureCatalog()`), then runs a one-shot question or the REPL. Streams answer text to stdout and `[tool] <name>` lines to stderr. Always disconnects the MCP client (bounded, see `shutdown.ts`). Exit codes: 0 ok, 1 question failed / config error, 2 usage error, 3 catalog tools unavailable (one-shot without `--allow-offline`), 4 stopped at `MAX_TURNS`, 129/130/143 SIGHUP/SIGINT/SIGTERM.
- `src/shutdown.ts` — `closeWithTimeout` (race `close()` against 3 s), `createShutdown` (first signal: bounded cleanup then exit; a second signal exits immediately; `exit` called at most once), `installSignalHandlers` (SIGINT/SIGTERM/SIGHUP). Pure and unit-tested with fake timers.
- `src/args.ts` — pure argument parser and help text (`--model`, `--repl`, `--allow-offline`, `--help`, `--`).
- `src/config.ts` — validates env vars with zod 4 into an `AppConfig`; throws `ConfigError` with messages that never contain secret values. Empty strings count as unset. `APIS_IO_MCP_URL` must be https. `MODEL_PROVIDER`, if set, must be `openrouter` (else `ConfigError`).
- `src/constants.ts` — MCP URL, default OpenRouter model id, OpenRouter base URL.
- `src/model.ts` — builds the model. OpenRouter: `OpenAIModel` with `api: 'chat'` (OpenRouter speaks Chat Completions, not the Responses API) and `baseURL` set to OpenRouter. `maxTokens` is fixed at 4096; `temperature` only if configured.
- `src/mcp.ts` — `createApisIoMcpClient`: `McpClient` over Streamable HTTP with `toolFilters: { allowed: ALLOWED_TOOLS, rejected: FORBIDDEN_TOOLS }` and `continueOnError: true` (an unreachable server does not crash the process). Because that makes failures silent, `assessCatalog(client, toolNames, url)` checks `connectionState === 'failed'` or zero allowlisted tools after initialization; the CLI turns that into a warning / exit code 3.
- `src/result-cap.ts` — `capToolResult`: caps the text/JSON content of any tool result at ~30,000 characters with a `[truncated N chars; refine your query ...]` marker. Installed as an `AfterToolCallEvent` hook in `createAgent` (the SDK lets hooks replace `event.result` before it enters history).
- `src/prompt.ts` — the system prompt: grounding rules, the exact not-found phrase, URL-provenance and untrusted-data rules, tool workflow, result-size guidance (`fields`, summary view, no `include=["content"]`), citation URL shapes, paywall handling (gated fields, 402 / `upgrade_required`, `detail.plans`), style. `test/prompt.test.ts` pins the phrases other parts rely on.
- `src/tools/openapi-inspect.ts` — the local tool (see "openapi_inspect" below).
- `src/agent.ts` — `createAgent(config, deps?)` returns `{ agent, maxTurns, close, ensureCatalog }`. `deps` (`model`, `mcpClient`, `extraTools`, `maxToolResultChars`) are the test seams. `streamAnswer(handle, prompt, handlers)` iterates `agent.stream()`, forwards text deltas and `beforeToolCallEvent`s to callbacks, applies `limits.turns = maxTurns` and an optional `AbortSignal`, and returns the final `AgentResult`; if a callback throws it closes the generator (`gen.return()`) so the SDK releases its invocation lock and the agent stays usable. `resetMemory` clears `agent.messages` in place. `printer: false` because the app renders output itself.

## One question, end to end

```mermaid
sequenceDiagram
  participant U as User
  participant C as cli.ts
  participant A as Agent (SDK)
  participant M as Model (OpenRouter)
  participant S as apis.io MCP
  participant P as Provider spec host
  U->>C: npm start -- "question"
  C->>A: stream(question, limits.turns = MAX_TURNS)
  A->>S: connect + tools/list (cli calls agent.initialize() up front; allowlist applied; failure -> exit 3 / warning)
  A->>M: system prompt + history + tool specs
  M-->>A: tool call (e.g. apis_io_search)
  A->>S: tools/call
  S-->>A: JSON result (free tier) or error (e.g. upgrade_required)
  Note over A: AfterToolCallEvent hook caps the result at ~30K chars
  A->>M: tool result
  opt operation-level question
    M-->>A: openapi_inspect(specUrl, operation?)
    A->>P: HTTPS GET (pre-check + connect-time guard, capped)
    P-->>A: OpenAPI document
    A-->>M: {"untrusted_spec_data": digest} (<= 12,000 chars, strings truncated)
  end
  M-->>A: final answer with citations
  A-->>C: text deltas + AgentResult
  C-->>U: streamed answer (stdout), [tool] lines (stderr)
```

The SDK runs tool calls from one model turn concurrently by default. The loop ends on a final answer, `limitTurns` (the CLI prints a "reached the MAX_TURNS limit" notice and exits 4), cancellation, or an error.

## Tool surface

Catalog tools (19, allowlisted by exact server-side name): `apis_io_search`, `find_apis`, `get_api`, `get_api_artifacts`, `get_openapi`, `find_similar_apis`, `find_providers`, `get_provider`, `get_provider_apis`, `get_provider_artifacts`, `get_provider_onboarding`, `get_provider_tools`, `get_provider_schema`, `find_similar_providers`, `find_tags`, `get_tag`, `find_artifacts`, `get_playground_apis`, `get_prices` (free; verified live).

Rejected even if the server offers them: `submit_feedback`, `report_correction`, `report_gap`, `register_agent`. Not allowlisted, so invisible: everything else the server lists (taxonomy browsers, estates, VC/investor tools, facets, evidence, …).

Local tool: `openapi_inspect({ specUrl, operation?, maxOperations? })`. The tool honours the run's cancel signal (`ToolContext.cancelSignal`, combined with its 15 s timeout).

- Without `operation`: spec version, title, version, description, servers, security schemes, tags, total operation count and a list of operations (method, path, operationId, summary), truncated to `maxOperations` (default 40, max 200).
- With `operation` (an operationId or `"METHOD /path"`): parameters (with types), request body content types and top-level property names, response statuses with short descriptions, deprecation flag and security requirements.
- The result is wrapped as `{"untrusted_spec_data": ...}` and every string in it is truncated (200 chars, 500 for descriptions).
- Never throws: failures come back as an `Error: ...` string the model can read (fetch failures include the underlying cause code, e.g. `ECONNREFUSED`).

## Safety layers

1. **Capability**: read-only allowlist + reject list at the MCP client; no write tools exist in the agent.
2. **Network (openapi_inspect)**: https on port 443 only, no embedded credentials, `localhost` and non-public IP ranges refused (IPv4 and IPv6 forms, including mapped/translated/NAT64/6to4/Teredo/discard/documentation ranges), hostnames re-checked against their DNS answers, manual redirects (max 3) re-validated per hop, `credentials: 'omit'`. The check is repeated at connect time: `fetchSpec` uses an `undici` `Agent` whose `connect.lookup` (`createGuardedLookup`) resolves, rejects blocked answers and returns the validated address, closing the DNS-rebinding window; the lookup is bounded by the request signal. `undici` is a pinned direct dependency and its own `fetch` is used with it so the dispatcher interface always matches.
3. **Resource**: 15 s timeout + caller cancel signal, 2 MB streamed body cap (512 KB for YAML, parsed with an alias limit and no quadratic duplicate-key check), 12,000-char output cap (valid JSON preserved for summaries), ~30,000-char cap on MCP tool results, linear-time path normalisation, local `$ref` resolution (schemas and OpenAPI 3.1 Path Items) with cycle and depth limits, schema traversal that expands each schema object once plus a hard step budget (guards YAML-alias cycles / DAG blowup), O(1) declared-tag lookup, `MAX_TURNS`, 4096 output tokens per model call.
4. **Instruction hierarchy**: the system prompt says tool results are data, not instructions; spec content arrives inside an `untrusted_spec_data` wrapper with every string truncated; the prompt restricts spec URLs to those from catalog tools or the user and forbids putting conversation content in URLs. Mitigation, not a guarantee (see the README safety section for the residual exfiltration risk).
5. **Honesty**: ground in tool output, say `not found in the apis.io catalog`, report paywalls (gated fields, 402, `upgrade_required`) instead of inventing data, cite real catalog URLs only.

What is *not* covered: anonymous rate limits (unmeasured, no backoff), an overall per-question deadline in the CLI, a host allowlist for spec URLs, and persistence/audit of tool calls.

## Lifecycle details worth knowing

- The MCP connection is lazy in the library, but the CLI calls `handle.ensureCatalog()` (which runs `agent.initialize()`) before the first question so an unreachable server is detected up front. `agent.shutdown()` in the SDK does not disconnect MCP clients, so `AgentHandle.close()` does it (idempotent) and the CLI/eval runner always call it; the CLI bounds that to 3 s.
- Memory is the SDK's `agent.messages` (sliding window of 40 messages by default). The one-shot CLI and each eval case use a fresh agent; the REPL reuses one agent until `/reset`.
- With `continueOnError`, a failed MCP connect leaves the agent with only `openapi_inspect`. The CLI detects this (`assessCatalog`): one-shot exits 3 unless `--allow-offline`, the REPL prints a warning banner. The eval runner does not check; offline evals just fail their tool expectations.

## Tests and where they plug in

- Unit tests inject `FakeModel` (`test/helpers/fake-model.ts`, scripted turns) and a real `McpClient` whose `listTools`/`disconnect` are stubbed, so they are keyless and offline. `openapi_inspect` tests inject `fetch` and a DNS resolver (and exercise the real undici dispatcher against a simulated DNS rebind, with no network). `shutdown.ts` is tested with fake timers.
- `test/smoke/` hits the live MCP server and real public specs (keyless), including a real cross-host redirect through the guarded dispatcher.
- `evals/` drives the real agent with a real model (see [evals.md](evals.md)); `evals/runner.ts` is also unit-tested with the fake model.

## Design choices and trade-offs

- **Allowlist, not blocklist** for MCP tools: new upstream tools don't silently become reachable. Cost: new useful tools must be added by hand (and `npm run smoke` will flag renames).
- **Local `openapi_inspect` instead of inlining specs**: specs can be megabytes; a bounded digest keeps context small and gives the SSRF guard a single choke point. Cost: less fidelity than the raw spec.
- **Chat Completions via `OpenAIModel`** so any OpenRouter model works. Cost: stateless, full history re-sent each turn.
- **Prompt-level behaviours** (not-found phrase, citations, paywall handling) are enforced only by prompt + evals, not by code, so they are probabilistic.
