import { Agent, AfterToolCallEvent, type AgentResult, type McpClient, type Model, type Tool } from '@strands-agents/sdk';
import type { AppConfig } from './config.js';
import { assessCatalog, createApisIoMcpClient, type CatalogStatus } from './mcp.js';
import { createModel } from './model.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { MAX_TOOL_RESULT_CHARS, capToolResult } from './result-cap.js';
import { openapiInspect } from './tools/openapi-inspect.js';

/** Injection points for tests. Everything defaults to the real thing. */
export interface AgentDeps {
  model?: Model;
  mcpClient?: McpClient;
  /** Extra tools appended after the MCP client and openapi_inspect. */
  extraTools?: Tool[];
  /** Cap (characters) applied to every tool result before it enters the conversation. Default 30,000. */
  maxToolResultChars?: number;
}

export interface AgentHandle {
  agent: Agent;
  /** Max model/tool turns per question (passed as `limits.turns` on each invocation). */
  maxTurns: number;
  /** Disconnect the MCP client (idempotent). The SDK's agent.shutdown() does not do this. */
  close: () => Promise<void>;
  /**
   * Connects (initializes the agent) and reports whether the apis.io catalog tools are actually available.
   * With `continueOnError` an unreachable MCP server is otherwise silent.
   */
  ensureCatalog: () => Promise<CatalogStatus>;
}

/** Build the agent. Nothing connects until the first invoke/stream (MCP connects lazily). */
export function createAgent(config: AppConfig, deps: AgentDeps = {}): AgentHandle {
  const mcpClient = deps.mcpClient ?? createApisIoMcpClient({ url: config.mcpUrl });
  const model = deps.model ?? createModel(config);

  const agent = new Agent({
    model,
    tools: [mcpClient, openapiInspect, ...(deps.extraTools ?? [])],
    systemPrompt: SYSTEM_PROMPT,
    printer: false, // we render output ourselves
  });

  // MCP results can be 50-500K chars; rewrite them before they enter the (re-sent every turn) history.
  const maxResultChars = deps.maxToolResultChars ?? MAX_TOOL_RESULT_CHARS;
  agent.addHook(AfterToolCallEvent, (event) => {
    event.result = capToolResult(event.result, maxResultChars);
  });

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => (closing ??= mcpClient.disconnect());

  const ensureCatalog = async (): Promise<CatalogStatus> => {
    await agent.initialize();
    return assessCatalog(mcpClient, agent.tools.map((t) => t.name), config.mcpUrl);
  };

  return { agent, maxTurns: config.maxTurns, close, ensureCatalog };
}

/** Forget the conversation (the SDK keeps memory in `agent.messages`, mutated in place). */
export function resetMemory(handle: AgentHandle): void {
  handle.agent.messages.splice(0);
}

export interface StreamHandlers {
  /** Called with each streamed text delta. */
  onText?: (text: string) => void;
  /** Called once per tool call, before it runs. */
  onToolCall?: (name: string, input: unknown) => void;
  /** Abort the in-flight run (e.g. on SIGINT). */
  signal?: AbortSignal;
}

/** Run one question on the agent, streaming text/tool events; returns the final AgentResult. */
export async function streamAnswer(
  handle: AgentHandle,
  prompt: string,
  handlers: StreamHandlers = {},
): Promise<AgentResult> {
  const gen = handle.agent.stream(prompt, {
    limits: { turns: handle.maxTurns },
    ...(handlers.signal ? { cancelSignal: handlers.signal } : {}),
  });
  let finished = false;
  try {
    let next = await gen.next();
    while (!next.done) {
      const ev = next.value;
      if (
        ev.type === 'modelStreamUpdateEvent' &&
        ev.event.type === 'modelContentBlockDeltaEvent' &&
        ev.event.delta.type === 'textDelta'
      ) {
        handlers.onText?.(ev.event.delta.text);
      } else if (ev.type === 'beforeToolCallEvent') {
        handlers.onToolCall?.(ev.toolUse.name, ev.toolUse.input);
      }
      next = await gen.next();
    }
    finished = true;
    return next.value;
  } finally {
    // If a handler threw (or we were interrupted), close the generator so the SDK releases its
    // "already processing an invocation" lock; otherwise the agent would be unusable afterwards.
    if (!finished) await gen.return(undefined as never).catch(() => undefined);
  }
}
