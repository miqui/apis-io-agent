import type { Model } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from './config.js';

const MAX_OUTPUT_TOKENS = 4096;

/** Build the OpenRouter chat model (no network I/O at construction). */
export function createModel(config: AppConfig): Model {
  return new OpenAIModel({
    api: 'chat', // OpenRouter speaks Chat Completions, not the Responses API
    apiKey: config.apiKey,
    clientConfig: {
      baseURL: config.baseUrl,
      defaultHeaders: {
        'HTTP-Referer': 'https://github.com/miqui/apis-io-agent',
        'X-Title': 'apis-io-agent',
      },
    },
    modelId: config.modelId,
    maxTokens: MAX_OUTPUT_TOKENS,
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
  });
}
