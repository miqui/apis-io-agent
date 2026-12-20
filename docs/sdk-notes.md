# Strands TypeScript SDK notes (verified)

Verified against the **installed** package `@strands-agents/sdk@1.29.0` (`node_modules/@strands-agents/sdk/dist/src/**/*.d.ts` and `agent/agent.js`),
Node v22, TypeScript 6.0.3. Items marked **(live)** were also exercised against https://apis.io/mcp/discover (keyless). Nothing here
was exercised against a real model (no API key was used); model-call behaviour is taken from the `.d.ts`/source only.

## Packages

| Package | Version | Why |
| --- | --- | --- |
| `@strands-agents/sdk` | 1.29.0 | Agent, tool, McpClient |
| `@modelcontextprotocol/client` | 2.6.0 | **Required** MCP client. SDK 1.29.0 declares it as a (non-optional) `peerDependency` `^2.0.0`; `mcp/client.d.ts` imports `Client`, `Transport` etc. from it. The legacy `@modelcontextprotocol/sdk` is NOT needed (it is only a devDependency of the SDK; the SDK only says legacy transports built from it stay assignable to `McpTransport`). |
| `openai` | 6.49.0 | Optional peer (`^6.45.0`) needed by `@strands-agents/sdk/models/openai` |
| `zod` | 4.6.7 | Peer `^4.5.4` — **Zod 4**, used by `tool()` |
| `yaml` | 2.9.1 | direct dep of this repo (the SDK also depends on it) |
| `undici` | 7.30.5 | direct dep: `openapi_inspect` fetches through an undici `Agent` with a connect-time DNS guard (`connect.lookup`). Its own `fetch` is used with that dispatcher (Node's built-in fetch bundles a different undici major, so don't mix). v7 supports Node >= 20.18; v8 needs >= 22.19, above this repo's `engines`. |

`@modelcontextprotocol/client` is installed explicitly (pinned) in `package.json` even though npm would auto-install the peer.

## Import paths

```ts
import { Agent, McpClient, tool } from '@strands-agents/sdk';        // root export (node condition -> dist/src/index.node.js)
import { OpenAIModel } from '@strands-agents/sdk/models/openai';      // subpath export; also exports OpenAIModelOptions types
```

Other root exports of note: `AgentResult`, `Message`, `TextBlock`, `ToolUseBlock`, `ToolResultBlock`, `Tool`, `ZodTool`, `FunctionTool`,
hook event classes (`BeforeToolCallEvent`, `AfterToolCallEvent`, `ModelStreamUpdateEvent`, `AgentResultEvent`, ...), `McpClient` + `McpToolFilters`
/`McpClientConfig`/... types, `McpStartupTimeoutError`. Type `AgentStreamEvent` is exported.

## OpenAIModel -> OpenRouter

Default API is the **Responses** API; pass `api: 'chat'` for Chat Completions (what OpenRouter needs). `OpenAIModelOptions` is a union discriminated on `api`.
`apiKey` may be a string or async function; `clientConfig` is the `openai` `ClientOptions` (so `baseURL`). **(compiled + constructed)**

```ts
const model = new OpenAIModel({
  api: 'chat',
  apiKey: process.env.OPENROUTER_API_KEY,               // falls back to OPENAI_API_KEY if omitted -> always pass it explicitly
  clientConfig: { baseURL: 'https://openrouter.ai/api/v1' },
  modelId: 'anthropic/claude-sonnet-5.5',
  // optional: temperature, maxTokens, topP, frequencyPenalty, presencePenalty, params (passthrough), cacheConfig
});
model.getConfig(); // -> { modelId: 'anthropic/claude-sonnet-5.5' }
```

Notes: constructing with a dummy key does not hit the network. Chat Completions sends `stream_options: {include_usage: true}` unless `params`
sets it (`params: { stream_options: null }` omits it). Don't pass `client` together with `apiKey`/`clientConfig`.

## Defining a custom tool (Zod)

`tool({ name, description, inputSchema: z.ZodType, callback })` -> `InvokableTool` (a `ZodTool`). Return value must be JSON-serializable;
callback may be sync, async, or an async generator (yielded values become `ToolStreamEvent`s). Second callback arg is optional `ToolContext`
(`toolUse`, `agent`, `invocationState`, `cancelSignal`, ...). Validation failures / thrown errors become an error `ToolResultBlock`, they do not crash the agent. **(compiled)**

```ts
const echo = tool({
  name: 'echo',
  description: 'Echo text',
  inputSchema: z.object({ text: z.string() }),
  callback: ({ text }) => ({ text }),
});
echo.toolSpec; // {"name":"echo","description":"echo","inputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false}}
await echo.invoke({ text: 'hi' });   // direct call, returns the raw result (errors throw) — handy in unit tests
```

## McpClient (Streamable HTTP)

`new McpClient(config)`; `config.url` (string | URL) automatically builds a **StreamableHTTP** transport (no manual transport import needed).
Other config: `headers`, `auth` (OAuth M2M), `authProvider`, `transport` (mutually exclusive with `url`), plus options:

| Option | Meaning |
| --- | --- |
| `toolFilters: { allowed?: Matcher[]; rejected?: Matcher[] }` | `Matcher = string \| RegExp \| (tool: McpTool) => boolean`. String = exact **server-side** tool name; RegExp matches from start of the name; `rejected` wins over `allowed`. **(live: `allowed: [/^search_/]` returned 0 tools of 50 — filter applied)** |
| `prefix` | agent-facing name becomes `<prefix>_<toolName>`; filters still match server-side names |
| `continueOnError` | `true` -> connect failures / overlong names are logged as warnings and swallowed; client state becomes `'failed'` and listing then yields no tools (agent runs without them). Default `false` -> errors throw (`McpStartupTimeoutError` on connect timeout). |
| `startupTimeout` | ms for whole connect (default 30000) |
| `disableMcpInstrumentation`, `progressCallback`, `elicitationCallback`, `tasksConfig`, `listMaxPages`, `logHandler` | see `mcp/client.d.ts` |

Lifecycle: **(live)**
- Connects **lazily** on first `listTools()`/call. `connect(reconnect?)` exists explicitly. `connectionState`: `'disconnected' | 'connected' | 'failed'`.
- Pass the client directly in `Agent({ tools: [client] })` (`ToolList = (Tool | McpClient | Agent | ToolList)[]`). `Agent.initialize()` (runs on first `invoke/stream`) calls `client.listTools()` and registers the tools; `onToolsChanged` keeps them refreshed.
- **`agent.shutdown()` does NOT disconnect MCP clients** (it only flushes memoryManager, per `agent.js`). Call `await client.disconnect()` yourself (e.g. in `finally`); `McpClient` also implements `Symbol.asyncDispose` (`await using client = new McpClient(...)`). After `disconnect()` state is `'disconnected'` (verified live).
- `client.listTools(opts?: { prefix?, toolFilters? })` returns `McpTool[]` with `.name`, `.description`, `.toolSpec.inputSchema` (JSON schema). Useful for tests/smoke without a model.
- Also: `listPrompts/getPrompt/listResources/readResource/listResourceTemplates`, `callTool(tool, args)`, `McpClient.loadServers(config)`.

```ts
const mcp = new McpClient({
  url: 'https://apis.io/mcp/discover',
  continueOnError: true,
  toolFilters: { allowed: ['apis_io_search', 'get_api', /^find_/] },
});
try {
  const agent = new Agent({ model, tools: [openapiInspect, mcp], printer: false, systemPrompt });
  // ...
} finally {
  await mcp.disconnect();
}
```

### apis.io MCP server — observed live (50 tools, anonymous)

Names: `apis_io_search` ("START HERE" federated search; all params optional: `q`, `return`, `tags`, `providers`, `limit` max 25, ...), `get_prices`, `get_playground_apis`,
`find_apis`, `get_api` (req `aid` = `provider:api-slug`), `find_providers`, `get_provider` (req `slug`), `find_tags`, `get_tag`, `find_industries`, `get_industry`, `find_estates`, `get_estate`,
`get_provider_estate`, `find_regions`, `get_region`, `find_countries`, `get_country`, `find_areas`, `get_area`, `find_regulations`, `get_regulation`, `find_extensions`, `get_extension`,
`find_tag_groups`, `get_tag_group`, `tag_group_tags`, `get_provider_tools`, `get_gateway_profile`, `get_provider_schema`, `get_provider_facets`, `get_provider_evidence`, `find_artifacts` (req `type`),
`get_provider_apis`, `get_provider_artifacts`, `get_api_artifacts`, `get_openapi` (req `aid`; returns the OpenAPI **url**, `include=["content"]` inlines the spec body),
`get_provider_onboarding`, `find_similar_providers`, `find_similar_apis`, `find_agents`, `find_vcs`, `get_vc`, `vc_portfolio`, `find_investors`, `submit_feedback` (req `problem`), `report_correction` (req `slug`, `wrong`).

**Caveat for "read-only" claims:** `submit_feedback` and `report_correction` are write-ish (they send reports to a human at apis.io). Use `toolFilters.rejected: ['submit_feedback', 'report_correction']` or an `allowed` list to keep the agent strictly read-only.
Every tool takes an optional `context` string. `get_prices` is free (and is on this repo's allowlist). Verified live 2026-12-20 (47 tools listed that day): `find_apis`/`find_providers`/`get_provider` take `fields` (array of top-level keys) and `view` (`summary`|`full`, default summary); `get_provider_apis` takes `fields`; `get_api`/`get_openapi`/`get_provider_apis`/`find_artifacts` take `include: ["content"]` (inlines artifact bodies; huge); `find_artifacts` requires `type` (plural: `openapis`, `mcp`, `asyncapis`, ...). The system prompt relies on these names and `npm run smoke` checks them.

## Agent

```ts
const agent = new Agent({
  model,                 // Model | ModelRouter | string (a string is a *Bedrock* model id — always pass an OpenAIModel instance)
  tools: [tool1, mcp],
  systemPrompt: '...',   // string | SystemPromptData
  printer: false,        // see below
  // also: messages, contextManager, toolExecutor ('concurrent' default | 'sequential'), retryStrategy, plugins, name, id, ...
});
```

**Default printer:** `printer` defaults to **true** and writes text/reasoning/tool usage to `process.stdout` as events occur. Disable with `printer: false` (the SDK's own `asTool` docs use it). Always set it to `false` when the app renders output itself.

### invoke() result — `AgentResult`

`await agent.invoke(input, options?)` -> `Promise<AgentResult>`. `input: string | ContentBlock[] | Message[] | ...`.

```ts
result.stopReason      // StopReason: 'endTurn' | 'toolUse' | 'maxTokens' | 'cancelled' | 'contentFiltered' | 'refusal'
                       //   | 'limitTurns' | 'limitTotalTokens' | 'limitOutputTokens' | ... | (string & {})
result.lastMessage     // Message { type:'message', role:'assistant', content: ContentBlock[] }  (blocks: textBlock {text}, toolUseBlock {name,toolUseId,input}, reasoningBlock, ...)
result.toString()      // text of lastMessage content (text/reasoning/citations blocks joined by '\n'); JSON if structuredOutput/interrupts present
result.metrics         // AgentMetrics | undefined: .accumulatedUsage { inputTokens, outputTokens, totalTokens, cacheReadInputTokens?, cacheWriteInputTokens? }, .toolUsage (Record by tool name)
result.structuredOutput, result.interrupts, result.invocationState, result.traces, result.invocationContext
```

`InvokeOptions`: `{ structuredOutputSchema?: ZodSchema, invocationState?, cancelSignal?: AbortSignal, limits?: { turns?, outputTokens?, totalTokens?, structuredOutputAttempts? } }`.
Use `limits.turns` to bound tool loops (stops with `stopReason: 'limitTurns'`) and `cancelSignal: AbortSignal.timeout(ms)` for timeouts (`'cancelled'`).
`agent.cancel()` also exists.

### Streaming — `agent.stream(input, options?)`

Returns `AsyncGenerator<AgentStreamEvent, AgentResult, undefined>`; iterate with `for await`, and the final `AgentResult` is the generator's **return value** (use manual `.next()` loop to capture it) — it is also emitted as an `agentResultEvent` (`event.result`). `invoke()` just drains `stream()`.

`AgentStreamEvent` is a discriminated union on `type`:

| `type` | Fields | Use |
| --- | --- | --- |
| `modelStreamUpdateEvent` | `event: ModelStreamEvent` (see below) | token streaming |
| `contentBlockEvent` | `contentBlock` | a completed block |
| `modelMessageEvent` | `message` | a completed assistant message |
| `beforeToolCallEvent` | `toolUse: {name, toolUseId, input}`, `tool`, `cancel` (settable) | show "calling tool X" |
| `toolStreamUpdateEvent` | `event: ToolStreamEvent {type:'toolStreamEvent', data}` | tool progress |
| `toolResultEvent` | `result: ToolResultBlock {toolUseId, status:'success'\|'error', content}` | tool result |
| `afterToolCallEvent` | `toolUse`, `error?`, ... | |
| `beforeInvocationEvent`/`afterInvocationEvent`/`beforeModelCallEvent`/`afterModelCallEvent`/`beforeToolsEvent`/`afterToolsEvent`/`messageAddedEvent`/`interruptEvent` | | lifecycle |
| `agentResultEvent` | `result: AgentResult` | final |

`ModelStreamEvent` types (`event.type`): `modelMessageStartEvent`, `modelContentBlockStartEvent`, **`modelContentBlockDeltaEvent`** (`delta`: `{type:'textDelta', text}` | `{type:'toolUseInputDelta', input}` | `{type:'reasoningContentDelta', ...}` | `{type:'citationsDelta', ...}`), `modelContentBlockStopEvent`, `modelMessageStopEvent`, `modelMetadataEvent` (usage/metrics), `modelRedactionEvent`.

```ts
// stream text tokens to stdout and obtain the final result (compiles under strict)
const gen = agent.stream('What APIs does Stripe publish?');
let next = await gen.next();
while (!next.done) {
  const ev = next.value;
  if (ev.type === 'modelStreamUpdateEvent' && ev.event.type === 'modelContentBlockDeltaEvent' && ev.event.delta.type === 'textDelta') {
    process.stdout.write(ev.event.delta.text);
  } else if (ev.type === 'beforeToolCallEvent') {
    console.error(`[tool] ${ev.toolUse.name}`, ev.toolUse.input);
  }
  next = await gen.next();
}
const result = next.value; // AgentResult
```

Hooks alternative: `agent.addHook(BeforeToolCallEvent, (e) => {...})` returns a cleanup fn. **Rewriting tool results:** `AfterToolCallEvent.result` is a mutable `ToolResultBlock`; assigning `event.result = event.result.with({ content })` replaces what enters the conversation history. This repo uses it (`src/result-cap.ts`) to cap MCP results at ~30K characters. Tool results from MCP arrive as `TextBlock`s (`.text`); local tools returning objects arrive as `JsonBlock`s (`.json`). **(verified in `.d.ts` + a unit test with a fake model)**

**Handler exceptions:** if code consuming `agent.stream()` throws mid-iteration without closing the generator, the SDK keeps its invocation lock and the next call fails with `ConcurrentInvocationError`. Call `gen.return()` in a `finally` (see `streamAnswer`).

### Conversation memory

- `agent.messages: Message[]` is mutated in place across `invoke`/`stream` calls, so **reusing one `Agent` instance gives multi-turn memory automatically**; a new `Agent` starts empty unless seeded via `messages: [...]`.
- Default conversation manager: `SlidingWindowConversationManager({ windowSize: 40 })` (messages, not turns) with tool-result truncation on overflow. `conversationManager` option is **deprecated** (removed in v2.0.0, logs a warning); use `contextManager` (`'auto'`, `'agentic'`, config, instance, or `false` = no trimming). Leaving both unset keeps the default window of 40.
- With a stateless model (OpenAI `api:'chat'`), the full history is re-sent every turn. (`stateful: true` exists only for the Responses API — not used here.)
- After a failed/aborted run the SDK keeps `messages` re-invokable (assistant tool-use messages are only appended after tool results exist).

## Tests / tooling facts used in this repo

- `vitest@5.1.2`, `eslint@10` flat config + `typescript-eslint@8`, `typescript@6`, `tsx@4`, `@types/node@22` (matches Node 22 LTS; SDK devDeps use 26 but that is not required).
- `test/smoke/mcp.smoke.test.ts` is a keyless live test: `new McpClient({url})`, `listTools()` > 0, `disconnect()` — passes against apis.io.
