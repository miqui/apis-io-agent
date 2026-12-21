import { BEDROCK_DEFAULT_MODEL_ID, DEFAULT_MODEL_ID } from './constants.js';

export const HELP_TEXT = `apis-io-agent - ask questions about the APIs catalogued on apis.io

Usage:
  npm start -- "<question>"        one-shot: stream the answer, then exit
  npm start                        interactive REPL (same as --repl)
  npm start -- --repl              interactive REPL; memory persists across questions

Options:
  --model <id>       model id (overrides MODEL_ID; default depends on MODEL_PROVIDER, see below)
  --repl             start the interactive REPL
  --allow-offline    keep going when the apis.io MCP server is unreachable (the agent then has NO catalog
                     tools). Without it, a one-shot question exits with code 3 in that case.
  -h, --help         show this help

REPL commands: /help, /reset (clear memory), /exit

Environment:
  OPENROUTER_API_KEY   required for the default openrouter provider
  MODEL_PROVIDER       openrouter (default) | bedrock (AWS default credentials chain)
  MODEL_ID             model id; default ${DEFAULT_MODEL_ID} (openrouter)
                       or ${BEDROCK_DEFAULT_MODEL_ID} (bedrock)
  APIS_IO_MCP_URL      override the apis.io MCP endpoint (must be https)
  MAX_TURNS            max model/tool turns per question (default 12)
  TEMPERATURE          optional sampling temperature (0-2)

Exit codes:
  0    ok
  1    the question failed, or invalid configuration
  2    usage error
  3    apis.io catalog tools unavailable (one-shot, without --allow-offline)
  4    stopped at the MAX_TURNS limit; the answer may be incomplete
  129  SIGHUP   130  SIGINT (Ctrl-C)   143  SIGTERM
`;

export type ParsedArgs =
  | { kind: 'help' }
  | { kind: 'repl'; model?: string; allowOffline?: true }
  | { kind: 'ask'; prompt: string; model?: string; allowOffline?: true }
  | { kind: 'error'; message: string };

/** Parse CLI arguments (without the node/script prefix). Pure; never exits or prints. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  let repl = false;
  let allowOffline = false;
  let model: string | undefined;
  const words: string[] = [];
  let flagsDone = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (flagsDone || !arg.startsWith('-') || arg === '-') {
      words.push(arg);
    } else if (arg === '--') {
      flagsDone = true;
    } else if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    } else if (arg === '--repl') {
      repl = true;
    } else if (arg === '--allow-offline') {
      allowOffline = true;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      let value: string | undefined;
      if (arg === '--model') {
        value = argv[++i];
      } else {
        value = arg.slice('--model='.length);
      }
      if (!value || value.startsWith('-')) {
        return { kind: 'error', message: '--model requires a model id, e.g. --model openai/gpt-5' };
      }
      model = value;
    } else {
      return { kind: 'error', message: `Unknown option: ${arg}` };
    }
  }

  const prompt = words.join(' ').trim();
  const extras = { ...(model === undefined ? {} : { model }), ...(allowOffline ? { allowOffline: true as const } : {}) };
  if (repl) {
    if (prompt) return { kind: 'error', message: '--repl cannot be combined with a question' };
    return { kind: 'repl', ...extras };
  }
  if (!prompt) return { kind: 'repl', ...extras };
  return { kind: 'ask', prompt, ...extras };
}
