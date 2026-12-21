import { createInterface } from 'node:readline/promises';
import { createAgent, resetMemory, streamAnswer, type AgentHandle } from './agent.js';
import { HELP_TEXT, parseArgs } from './args.js';
import { ConfigError, loadConfig } from './config.js';
import type { CatalogStatus } from './mcp.js';
import { closeWithTimeout, createShutdown, installSignalHandlers } from './shutdown.js';

/** Exit codes (documented in --help and the README). */
const EXIT = { ok: 0, failed: 1, usage: 2, catalogUnavailable: 3, turnLimit: 4, interrupted: 130 } as const;

const REPL_HELP = `Commands: /help  show this help | /reset  clear conversation memory | /exit  quit (or Ctrl-D)
Anything else is sent to the agent as a question.`;

/** Run one question, streaming the answer to stdout and tool names to stderr. Returns the exit code it maps to. */
async function ask(handle: AgentHandle, prompt: string, signal: AbortSignal): Promise<number> {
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
      return EXIT.turnLimit;
    }
    if (result.stopReason === 'cancelled') {
      process.stderr.write('[cancelled]\n');
      return EXIT.interrupted;
    }
    return EXIT.ok;
  } catch (err) {
    if (streamed && !endedWithNewline) process.stdout.write('\n');
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.failed;
  }
}

/** Interactive loop. `current.controller` is the in-flight question's AbortController (shared with the signal handlers). */
async function repl(handle: AgentHandle, shutdown: (code: number) => void, current: { controller?: AbortController }): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'apis> ' });
  rl.on('SIGINT', () => {
    const controller = current.controller;
    if (!controller) {
      rl.close(); // Ctrl-C at the prompt quits
    } else if (!controller.signal.aborted) {
      controller.abort(); // first Ctrl-C interrupts the running question and stays in the REPL
    } else {
      shutdown(EXIT.interrupted); // the question is not winding down: leave (a further Ctrl-C exits immediately)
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
        current.controller = new AbortController();
        await ask(handle, line, current.controller.signal);
        current.controller = undefined;
      }
      rl.prompt();
    }
  } finally {
    rl.close();
  }
}

function warnCatalogUnavailable(status: CatalogStatus, continuing: string): void {
  process.stderr.write(
    `\n!!! WARNING: ${status.message ?? 'apis.io catalog tools are unavailable.'}\n!!! ${continuing}\n\n`,
  );
}

let closedInTime = true;

async function main(): Promise<number> {
  try {
    process.loadEnvFile(); // optional .env in cwd; never overrides variables already set
  } catch {
    /* no .env file: fine */
  }

  const args = parseArgs(process.argv.slice(2));
  if (args.kind === 'help') {
    process.stdout.write(HELP_TEXT);
    return EXIT.ok;
  }
  if (args.kind === 'error') {
    process.stderr.write(`${args.message}\nRun with --help for usage.\n`);
    return EXIT.usage;
  }

  let handle: AgentHandle;
  try {
    const env = args.model ? { ...process.env, MODEL_ID: args.model } : process.env;
    handle = createAgent(loadConfig(env));
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      return EXIT.failed;
    }
    throw err;
  }

  // Always release the MCP connection, including on Ctrl-C / SIGTERM / SIGHUP, but never hang on it:
  // cleanup is bounded to 3s and a second signal exits immediately.
  const shutdown = createShutdown({ close: () => handle.close(), exit: (code) => process.exit(code) });
  const current: { controller?: AbortController } = {};
  installSignalHandlers(process, shutdown, () => current.controller?.abort());

  try {
    // MCP connects lazily; connect now so an unreachable server is reported loudly instead of silently
    // leaving the agent without catalog tools.
    const catalog = await handle.ensureCatalog();
    if (!catalog.ok) {
      if (args.kind === 'ask' && !args.allowOffline) {
        process.stderr.write(`Error: ${catalog.message ?? 'apis.io catalog tools are unavailable.'} Pass --allow-offline to continue anyway.\n`);
        return EXIT.catalogUnavailable;
      }
      warnCatalogUnavailable(
        catalog,
        args.kind === 'ask' || args.allowOffline
          ? 'Continuing WITHOUT apis.io catalog tools (--allow-offline). Answers will NOT be grounded in catalog data.'
          : 'The REPL will run WITHOUT apis.io catalog tools. Answers will NOT be grounded in catalog data.',
      );
    }

    if (args.kind === 'ask') {
      current.controller = new AbortController();
      return await ask(handle, args.prompt, current.controller.signal);
    }
    await repl(handle, shutdown, current);
    return EXIT.ok;
  } finally {
    closedInTime = await closeWithTimeout(() => handle.close());
  }
}

main().then(
  (code) => {
    process.exitCode = code;
    if (!closedInTime) process.exit(code); // a hung disconnect must not keep the process alive
  },
  (err: unknown) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    if (!closedInTime) process.exit(1);
  },
);
