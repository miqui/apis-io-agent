export const HELP_TEXT = `apis-io-agent - ask questions about the APIs catalogued on apis.io

Usage:
  npm start -- "<question>"        one-shot: stream the answer, then exit
  npm start                        interactive REPL (same as --repl)
  npm start -- --repl              interactive REPL; memory persists across questions

Options:
  --model <id>   model id (overrides MODEL_ID; default anthropic/claude-sonnet-5.5)
  --repl         start the interactive REPL
  -h, --help     show this help

REPL commands: /help, /reset (clear memory), /exit

Environment:
  OPENROUTER_API_KEY   required for the default openrouter provider
  MODEL_PROVIDER       openrouter (default) | bedrock (AWS default credentials chain)
  MODEL_ID             model id (default anthropic/claude-sonnet-5.5)
  APIS_IO_MCP_URL      override the apis.io MCP endpoint
  MAX_TURNS            max model/tool turns per question (default 12)
  TEMPERATURE          optional sampling temperature (0-2)
`;

export type ParsedArgs =
  | { kind: 'help' }
  | { kind: 'repl'; model?: string }
  | { kind: 'ask'; prompt: string; model?: string }
  | { kind: 'error'; message: string };

/** Parse CLI arguments (without the node/script prefix). Pure; never exits or prints. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  let repl = false;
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
  const withModel = model === undefined ? {} : { model };
  if (repl) {
    if (prompt) return { kind: 'error', message: '--repl cannot be combined with a question' };
    return { kind: 'repl', ...withModel };
  }
  if (!prompt) return { kind: 'repl', ...withModel };
  return { kind: 'ask', prompt, ...withModel };
}
