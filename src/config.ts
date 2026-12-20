import { z } from 'zod';
import { APIS_IO_MCP_URL, BEDROCK_DEFAULT_MODEL_ID, DEFAULT_MODEL_ID, OPENROUTER_BASE_URL } from './constants.js';

export type Provider = 'openrouter' | 'bedrock';

export interface AppConfig {
  provider: Provider;
  modelId: string;
  /** OpenRouter API key (openrouter provider only). Never log this. */
  apiKey?: string;
  /** OpenAI-compatible base URL (openrouter provider). */
  baseUrl: string;
  mcpUrl: string;
  maxTurns: number;
  temperature?: number;
}

/** A user-fixable configuration problem. The message is safe to print (never contains secrets). */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Empty / whitespace-only env values are treated as unset. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema.optional());

const envSchema = z.object({
  MODEL_PROVIDER: optional(
    z.enum(['openrouter', 'bedrock'], { error: 'must be "openrouter" or "bedrock"' }),
  ),
  MODEL_ID: optional(z.string().trim()),
  OPENROUTER_API_KEY: optional(z.string().trim()),
  APIS_IO_MCP_URL: optional(z.url({ protocol: /^https$/, error: 'must be a valid https URL' })),
  MAX_TURNS: optional(
    z.coerce
      .number({ error: 'must be an integer between 1 and 100' })
      .int({ error: 'must be an integer between 1 and 100' })
      .min(1, { error: 'must be an integer between 1 and 100' })
      .max(100, { error: 'must be an integer between 1 and 100' }),
  ),
  TEMPERATURE: optional(
    z.coerce.number({ error: 'must be a number between 0 and 2' }).min(0, { error: 'must be a number between 0 and 2' }).max(2, { error: 'must be a number between 0 and 2' }),
  ),
});

const MISSING_KEY_MESSAGE = [
  'OPENROUTER_API_KEY is not set.',
  'Create a key at https://openrouter.ai/keys, then run:',
  '  export OPENROUTER_API_KEY=<your key>',
  '(or put OPENROUTER_API_KEY=<your key> in a .env file in the current directory).',
  'To use AWS Bedrock instead: export MODEL_PROVIDER=bedrock',
].join('\n');

/**
 * Build the app config from environment variables, validating with zod.
 * Throws {@link ConfigError} with a friendly message (never including secret values).
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  const provider: Provider = e.MODEL_PROVIDER ?? 'openrouter';

  if (provider === 'openrouter' && !e.OPENROUTER_API_KEY) {
    throw new ConfigError(MISSING_KEY_MESSAGE);
  }

  return {
    provider,
    modelId: e.MODEL_ID ?? (provider === 'bedrock' ? BEDROCK_DEFAULT_MODEL_ID : DEFAULT_MODEL_ID),
    ...(provider === 'openrouter' && e.OPENROUTER_API_KEY ? { apiKey: e.OPENROUTER_API_KEY } : {}),
    baseUrl: OPENROUTER_BASE_URL,
    mcpUrl: e.APIS_IO_MCP_URL ?? APIS_IO_MCP_URL,
    maxTurns: e.MAX_TURNS ?? 12,
    ...(e.TEMPERATURE !== undefined ? { temperature: e.TEMPERATURE } : {}),
  };
}
