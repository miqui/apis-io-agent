import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { APIS_IO_MCP_URL, DEFAULT_MODEL_ID, OPENROUTER_BASE_URL } from '../src/constants.js';

const SECRET = 'sk-or-v1-super-secret-value-123';

describe('loadConfig', () => {
  it('applies defaults for openrouter', () => {
    const cfg = loadConfig({ OPENROUTER_API_KEY: SECRET });
    expect(cfg).toMatchObject({
      provider: 'openrouter',
      modelId: DEFAULT_MODEL_ID,
      apiKey: SECRET,
      baseUrl: OPENROUTER_BASE_URL,
      mcpUrl: APIS_IO_MCP_URL,
      maxTurns: 12,
    });
    expect(cfg.temperature).toBeUndefined();
  });

  it('throws a friendly ConfigError naming the env var when the key is missing', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    try {
      loadConfig({ OPENROUTER_API_KEY: '' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const msg = (e as Error).message;
      expect(msg).toContain('OPENROUTER_API_KEY');
      expect(msg).toMatch(/export OPENROUTER_API_KEY=/);
      expect(msg).not.toContain(SECRET);
    }
  });

  it('treats a whitespace-only key as missing', () => {
    expect(() => loadConfig({ OPENROUTER_API_KEY: '   ' })).toThrow(/OPENROUTER_API_KEY/);
  });

  it('never echoes the key when another variable is invalid', () => {
    try {
      loadConfig({ OPENROUTER_API_KEY: SECRET, MAX_TURNS: 'banana' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).not.toContain(SECRET);
    }
  });

  it('honours overrides', () => {
    const cfg = loadConfig({
      OPENROUTER_API_KEY: SECRET,
      MODEL_ID: 'openai/gpt-5',
      APIS_IO_MCP_URL: 'https://mcp.example.test/mcp',
      MAX_TURNS: '5',
      TEMPERATURE: '0.2',
    });
    expect(cfg.modelId).toBe('openai/gpt-5');
    expect(cfg.mcpUrl).toBe('https://mcp.example.test/mcp');
    expect(cfg.maxTurns).toBe(5);
    expect(cfg.temperature).toBe(0.2);
  });

  it('treats empty optional vars as unset', () => {
    const cfg = loadConfig({ OPENROUTER_API_KEY: SECRET, MODEL_ID: '', MAX_TURNS: '', APIS_IO_MCP_URL: '' });
    expect(cfg.modelId).toBe(DEFAULT_MODEL_ID);
    expect(cfg.maxTurns).toBe(12);
    expect(cfg.mcpUrl).toBe(APIS_IO_MCP_URL);
  });

  it('keeps the OpenRouter default for the openrouter provider', () => {
    expect(loadConfig({ OPENROUTER_API_KEY: SECRET, MODEL_PROVIDER: 'openrouter' }).modelId).toBe(DEFAULT_MODEL_ID);
  });

  it.each(['bedrock', 'nope', 'OpenRouter '])('rejects MODEL_PROVIDER=%s with a clear ConfigError', (v) => {
    const run = () => loadConfig({ MODEL_PROVIDER: v, OPENROUTER_API_KEY: SECRET });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(/MODEL_PROVIDER: only openrouter is supported/);
  });

  it('accepts MODEL_PROVIDER=openrouter, and treats an empty one as unset', () => {
    expect(loadConfig({ MODEL_PROVIDER: '', OPENROUTER_API_KEY: SECRET }).provider).toBe('openrouter');
  });

  it('a non-openrouter MODEL_PROVIDER is rejected even without a key', () => {
    expect(() => loadConfig({ MODEL_PROVIDER: 'bedrock' })).toThrow(/only openrouter is supported/);
  });

  it('the missing-key message only talks about OpenRouter', () => {
    expect(() => loadConfig({})).toThrow(/OPENROUTER_API_KEY is not set/);
    try {
      loadConfig({});
    } catch (e) {
      expect((e as Error).message).not.toMatch(/bedrock|aws|MODEL_PROVIDER/i);
    }
  });

  it.each(['abc', '0', '-3', '2.5', '1000'])('rejects invalid MAX_TURNS=%s', (v) => {
    expect(() => loadConfig({ OPENROUTER_API_KEY: SECRET, MAX_TURNS: v })).toThrow(ConfigError);
    expect(() => loadConfig({ OPENROUTER_API_KEY: SECRET, MAX_TURNS: v })).toThrow(/MAX_TURNS/);
  });

  it('rejects an invalid MCP URL', () => {
    expect(() => loadConfig({ OPENROUTER_API_KEY: SECRET, APIS_IO_MCP_URL: 'not a url' })).toThrow(/APIS_IO_MCP_URL/);
  });

  it.each(['http://apis.io/mcp/discover', 'http://localhost:9999/mcp', 'ftp://apis.io/mcp', 'ws://apis.io/mcp'])(
    'requires https for APIS_IO_MCP_URL (rejects %s)',
    (url) => {
      expect(() => loadConfig({ OPENROUTER_API_KEY: SECRET, APIS_IO_MCP_URL: url })).toThrow(ConfigError);
      expect(() => loadConfig({ OPENROUTER_API_KEY: SECRET, APIS_IO_MCP_URL: url })).toThrow(/APIS_IO_MCP_URL.*https/);
    },
  );
});
