import { Agent, type AgentResult, type McpClient, type Model, type Tool } from '@strands-agents/sdk';
import type { AppConfig } from './config.js';
import { createApisIoMcpClient } from './mcp.js';
import { createModel } from './model.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { openapiInspect } from './tools/openapi-inspect.js';

/** Injection points for tests. Everything defaults to the real thing. */
export interface AgentDeps {
  model?: Model;
  mcpClient?: McpClient;
  /** Extra tools appended after the MCP client and openapi_inspect. */
  extraTools?: Tool[];
}

export interface AgentHandle {
  agent: Agent;
  /** Max model/tool turns per question (passed as `limits.turns` on each invocation). */
  maxTurns: number;
  /** Disconnect the MCP client (idempotent). The SDK's agent.shutdown() does not do this. */
  close: () => Promise<void>;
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

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => (closing ??= mcpClient.disconnect());

  return { agent, maxTurns: config.maxTurns, close };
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
  return next.value;
}
