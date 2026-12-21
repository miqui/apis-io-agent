/** The slice of `readline/promises`' Interface the REPL loop needs (so the loop is unit-testable with a fake). */
export interface ReplReadline extends AsyncIterable<string> {
  on(event: 'close', listener: () => void): unknown;
  prompt(): void;
  close(): void;
  /** Set by Node once the interface is closed (also covers a close that happened before we subscribed). */
  readonly closed?: boolean;
}

/** What a line handler can ask for: `'exit'` leaves the loop; anything else continues. */
export type LineResult = 'exit' | void;

/**
 * Drives a line-oriented REPL: prompt, hand each non-blank trimmed line to `handleLine`, prompt again.
 *
 * Input can end (piped stdin hits EOF, Ctrl-D) while a slow answer is still pending. Newer Node versions throw
 * `ERR_USE_AFTER_CLOSE` from `rl.prompt()` on a closed interface, so the loop tracks the `close` event and never
 * prompts after it; the pending line is still handled to completion and the loop then ends normally.
 */
export async function runReplLoop(
  rl: ReplReadline,
  handleLine: (line: string) => LineResult | Promise<LineResult>,
): Promise<void> {
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });
  const prompt = (): void => {
    if (!closed && rl.closed !== true) rl.prompt();
  };

  prompt();
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (line !== '') {
        if ((await handleLine(line)) === 'exit') break;
      }
      prompt();
    }
  } finally {
    rl.close();
  }
}
