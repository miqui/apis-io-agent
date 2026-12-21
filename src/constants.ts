/** apis.io official Streamable-HTTP MCP server (anonymous free tier, read-only). */
export const APIS_IO_MCP_URL = 'https://apis.io/mcp/discover';

/** Default OpenRouter model id; override with the MODEL_ID env var. */
export const DEFAULT_MODEL_ID = 'anthropic/claude-sonnet-5.5';

/**
 * Default AWS Bedrock model id (a cross-region "global" inference profile), used when MODEL_PROVIDER=bedrock and
 * MODEL_ID is unset. Taken from the Strands Bedrock docs examples; not verified against a live AWS account.
 * Your account must have model access enabled for it; override with MODEL_ID if yours differs.
 */
export const BEDROCK_DEFAULT_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';

/** OpenRouter's OpenAI-compatible API base URL. */
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
