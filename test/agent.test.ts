import { McpClient, tool } from '@strands-agents/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgent, resetMemory, streamAnswer, type AgentHandle } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { SYSTEM_PROMPT } from '../src/prompt.js';
import { FakeModel } from './helpers/fake-model.js';

const baseEnv = { OPENROUTER_API_KEY: 'sk-test' };

/** A real McpClient that never connects: listTools/disconnect are stubbed. */
function offlineMcp() {
  const client = new McpClient({ url: 'http://127.0.0.1:1/mcp' });
  vi.spyOn(client, 'listTools').mockResolvedValue([]);
  const disconnect = vi.spyOn(client, 'disconnect').mockResolvedValue();
  return { client, disconnect };
}

const echo = tool({
  name: 'echo',
  description: 'Echo text back',
  inputSchema: z.object({ text: z.string() }),
  callback: ({ text }) => ({ echoed: text }),
});

let handle: AgentHandle | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.restoreAllMocks();
});

describe('createAgent', () => {
  it('answers with the injected fake model and sends the system prompt', async () => {
    const model = new FakeModel([{ text: 'Hello from the fake model' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client });

    const result = await handle.agent.invoke('hi');
    expect(result.toString()).toBe('Hello from the fake model');
    expect(model.calls[0]?.options?.systemPrompt).toBe(SYSTEM_PROMPT);
  });

  it('registers openapi_inspect alongside the MCP tools', async () => {
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model: new FakeModel([{ text: 'x' }]), mcpClient: client });
    await handle.agent.initialize();
    expect(handle.agent.tools.map((t) => t.name)).toContain('openapi_inspect');
  });

  it('close() disconnects the MCP client exactly once, even if called twice', async () => {
    const { client, disconnect } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model: new FakeModel([{ text: 'x' }]), mcpClient: client });
    await handle.close();
    await handle.close();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('keeps conversation memory across invocations on one agent', async () => {
    const model = new FakeModel([{ text: 'first' }, { text: 'second' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client });
    await handle.agent.invoke('q1');
    await handle.agent.invoke('q2');
    expect(model.calls[1]?.messages.length).toBeGreaterThan(model.calls[0]?.messages.length ?? 0);
    expect(handle.agent.messages.length).toBe(4);
  });

  it('resetMemory() clears the conversation', async () => {
    const model = new FakeModel([{ text: 'a' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client });
    await handle.agent.invoke('q1');
    expect(handle.agent.messages.length).toBe(2);
    resetMemory(handle);
    expect(handle.agent.messages.length).toBe(0);
    await handle.agent.invoke('q2');
    expect(model.calls[1]?.messages.length).toBe(1);
  });
});

describe('streamAnswer', () => {
  it('streams text deltas, reports tool calls, and returns the final result', async () => {
    const model = new FakeModel([{ toolUse: { name: 'echo', input: { text: 'ping' } } }, { text: 'done: ping' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client, extraTools: [echo] });

    const text: string[] = [];
    const tools: string[] = [];
    const result = await streamAnswer(handle, 'use the tool', {
      onText: (t) => text.push(t),
      onToolCall: (name) => tools.push(name),
    });
    expect(tools).toEqual(['echo']);
    expect(text.join('')).toBe('done: ping');
    expect(result.stopReason).toBe('endTurn');
  });

  it('bounds the tool loop with maxTurns', async () => {
    const model = new FakeModel([{ toolUse: { name: 'echo', input: { text: 'again' } } }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig({ ...baseEnv, MAX_TURNS: '2' }), { model, mcpClient: client, extraTools: [echo] });
    const result = await streamAnswer(handle, 'loop forever', {});
    expect(result.stopReason).toBe('limitTurns');
    expect(model.calls.length).toBe(2);
  });

  it('releases the agent when onText throws, so the next question works (I2)', async () => {
    const model = new FakeModel([{ text: 'one' }, { text: 'two' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client });
    await expect(
      streamAnswer(handle, 'q1', {
        onText: () => {
          throw new Error('render failed');
        },
      }),
    ).rejects.toThrow('render failed');
    const second = await streamAnswer(handle, 'q2', {});
    expect(second.toString()).toBe('two');
  });

  it('releases the agent when onToolCall throws (I2)', async () => {
    const model = new FakeModel([{ toolUse: { name: 'echo', input: { text: 'a' } } }, { text: 'fine' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client, extraTools: [echo] });
    await expect(
      streamAnswer(handle, 'q1', {
        onToolCall: () => {
          throw new Error('print failed');
        },
      }),
    ).rejects.toThrow('print failed');
    const second = await streamAnswer(handle, 'q2', {});
    expect(second.toString().length).toBeGreaterThan(0);
  });
});

describe('tool result cap', () => {
  const huge = tool({
    name: 'huge',
    description: 'Returns a giant payload',
    inputSchema: z.object({}),
    callback: () => ({ blob: 'y'.repeat(120_000) }),
  });

  it('caps oversized tool results before they reach the model, with a truncation marker', async () => {
    const model = new FakeModel([{ toolUse: { name: 'huge', input: {} } }, { text: 'ok' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client, extraTools: [huge] });
    await streamAnswer(handle, 'go', {});
    const second = model.calls[1]?.messages ?? [];
    const toolResultMsg = second[second.length - 1];
    const blocks = JSON.stringify(toolResultMsg);
    expect(blocks.length).toBeLessThan(31_500);
    expect(blocks).toContain('truncated');
    expect(blocks).toContain('refine your query');
  });

  it('honours a configurable cap and leaves small results alone', async () => {
    const model = new FakeModel([{ toolUse: { name: 'echo', input: { text: 'small' } } }, { text: 'ok' }]);
    const { client } = offlineMcp();
    handle = createAgent(loadConfig(baseEnv), { model, mcpClient: client, extraTools: [echo], maxToolResultChars: 5 });
    await streamAnswer(handle, 'go', {});
    const second = model.calls[1]?.messages ?? [];
    const blocks = JSON.stringify(second[second.length - 1]);
    expect(blocks).toContain('truncated');
  });
});

describe('ensureCatalog (I3)', () => {
  it('reports not ok with a message when no catalog tools are available (stubbed unreachable client)', async () => {
    const { client } = offlineMcp();
    vi.spyOn(client, 'connectionState', 'get').mockReturnValue('failed');
    handle = createAgent(loadConfig(baseEnv), { model: new FakeModel([{ text: 'x' }]), mcpClient: client });
    const status = await handle.ensureCatalog();
    expect(status.ok).toBe(false);
    expect(status.connectionState).toBe('failed');
    expect(status.message).toMatch(/unreachable/i);
  });

  it('reports ok when allowlisted catalog tools are registered', async () => {
    const { client } = offlineMcp();
    const fakeCatalogTool = tool({ name: 'apis_io_search', description: 'stub', inputSchema: z.object({}), callback: () => ({}) });
    vi.spyOn(client, 'connectionState', 'get').mockReturnValue('connected');
    handle = createAgent(loadConfig(baseEnv), { model: new FakeModel([{ text: 'x' }]), mcpClient: client, extraTools: [fakeCatalogTool] });
    expect(await handle.ensureCatalog()).toMatchObject({ ok: true, toolCount: 1 });
  });
});
