import { createInterface } from 'node:readline/promises';
import { createAgent, resetMemory, streamAnswer, type AgentHandle } from './agent.js';
import { HELP_TEXT, parseArgs } from './args.js';
import { ConfigError, loadConfig } from './config.js';

const REPL_HELP = `Commands: /help  show this help | /reset  clear conversation memory | /exit  quit (or Ctrl-D)
Anything else is sent to the agent as a question.`;

/** Run one question, streaming the answer to stdout and tool names to stderr. */
async function ask(handle: AgentHandle, prompt: string, signal: AbortSignal): Promise<boolean> {
  let streamed = false;
  let endedWithNewline = true;
  try {
    const result = await streamAnswer(handle, prompt, {
      signal,
      onText: (t) => {
        streamed = true;
        endedWithNewline = t.endsWith('\n');
        process.stdout.write(t);
      },
      onToolCall: (name) => {
        if (streamed && !endedWithNewline) {
          process.stdout.write('\n');
          endedWithNewline = true;
        }
        process.stderr.write(`[tool] ${name}\n`);
      },
    });
    if (!streamed) process.stdout.write(result.toString());
    if (!endedWithNewline || !streamed) process.stdout.write('\n');
    if (result.stopReason === 'limitTurns') {
      process.stderr.write('[stopped] reached the MAX_TURNS limit; the answer above may be incomplete.\n');
    } else if (result.stopReason === 'cancelled') {
      process.stderr.write('[cancelled]\n');
    }
    return true;
  } catch (err) {
    if (streamed && !endedWithNewline) process.stdout.write('\n');
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return false;
  }
}

async function repl(handle: AgentHandle): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'apis> ' });
  let controller: AbortController | undefined;
  rl.on('SIGINT', () => {
    if (controller) {
      controller.abort(); // interrupt the running question, stay in the REPL
    } else {
      rl.close();
    }
  });

  if (process.stdin.isTTY) {
    process.stdout.write(`apis-io-agent REPL - ask about APIs on apis.io.\n${REPL_HELP}\n`);
  }
  rl.prompt();
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (line === '/exit' || line === '/quit') break;
      if (line === '/help') {
        process.stdout.write(`${REPL_HELP}\n`);
      } else if (line === '/reset') {
        resetMemory(handle);
        process.stdout.write('Conversation memory cleared.\n');
      } else if (line) {
        controller = new AbortController();
        await ask(handle, line, controller.signal);
        controller = undefined;
      }
      rl.prompt();
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  try {
    process.loadEnvFile(); // optional .env in cwd; never overrides variables already set
  } catch {
    /* no .env file: fine */
  }

  const args = parseArgs(process.argv.slice(2));
  if (args.kind === 'help') {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (args.kind === 'error') {
    process.stderr.write(`${args.message}\nRun with --help for usage.\n`);
    return 2;
  }

  let handle: AgentHandle;
  try {
    const env = args.model ? { ...process.env, MODEL_ID: args.model } : process.env;
    handle = createAgent(loadConfig(env));
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    throw err;
  }

  const close = (): Promise<void> => handle.close().catch(() => undefined);

  // Always release the MCP connection, including on Ctrl-C.
  let exiting = false;
  const shutdown = (code: number): void => {
    if (exiting) return;
    exiting = true;
    void close().finally(() => process.exit(code));
  };

  try {
    if (args.kind === 'ask') {
      const controller = new AbortController();
      process.once('SIGINT', () => {
        controller.abort();
        shutdown(130);
      });
      return (await ask(handle, args.prompt, controller.signal)) ? 0 : 1;
    }
    process.on('SIGINT', () => shutdown(130)); // covers non-TTY stdin, where readline doesn't intercept Ctrl-C
    await repl(handle);
    return 0;
  } finally {
    await close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
