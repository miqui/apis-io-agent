import { BedrockModel } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { BEDROCK_DEFAULT_MODEL_ID, OPENROUTER_BASE_URL } from '../src/constants.js';
import { createModel } from '../src/model.js';

describe('createModel', () => {
  it('builds an OpenAIModel on the chat API pointing at OpenRouter', () => {
    const model = createModel(
      loadConfig({ OPENROUTER_API_KEY: 'sk-test', MODEL_ID: 'openai/gpt-5', TEMPERATURE: '0.3' }),
    );
    expect(model).toBeInstanceOf(OpenAIModel);
    const m = model as OpenAIModel;
    expect(m.api).toBe('chat');
    expect(m.modelId).toBe('openai/gpt-5');
    expect(m.getConfig()).toMatchObject({ modelId: 'openai/gpt-5', maxTokens: 4096, temperature: 0.3 });
    // The openai client is private; peek at it to verify routing + headers (test-only).
    const client = (
      m as unknown as {
        _client: { baseURL: string; apiKey: string; _options?: { defaultHeaders?: Record<string, string> } };
      }
    )._client;
    expect(client.baseURL).toBe(OPENROUTER_BASE_URL);
    expect(client.apiKey).toBe('sk-test');
    expect(client._options?.defaultHeaders).toMatchObject({ 'X-Title': 'apis-io-agent' });
  });

  it('builds a BedrockModel for the bedrock provider', () => {
    const model = createModel(
      loadConfig({ MODEL_PROVIDER: 'bedrock', MODEL_ID: 'global.anthropic.claude-sonnet-4-6' }),
    );
    expect(model).toBeInstanceOf(BedrockModel);
    expect(model.getConfig().modelId).toBe('global.anthropic.claude-sonnet-4-6');
  });

  it('uses the Bedrock-specific default id (not the OpenRouter id) when MODEL_ID is unset', () => {
    const model = createModel(loadConfig({ MODEL_PROVIDER: 'bedrock' }));
    expect(model.getConfig().modelId).toBe(BEDROCK_DEFAULT_MODEL_ID);
  });
});
