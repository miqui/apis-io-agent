import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { runReplLoop, type ReplReadline } from '../src/repl.js';

/** Mimics node:readline/promises: lines are an async iterable, 'close' fires on EOF, and prompt() after close throws like Node 24+. */
class FakeReadline extends EventEmitter implements ReplReadline {
  closed = false;
  prompts = 0;
  private queue: string[];
  private waiter: ((r: IteratorResult<string>) => void) | undefined;
  constructor(lines: string[], private readonly closeAfterDelivery = true) {
    super();
    this.queue = [...lines];
  }
  prompt(): void {
    if (this.closed) throw Object.assign(new Error('readline was closed'), { code: 'ERR_USE_AFTER_CLOSE' });
    this.prompts++;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
    this.waiter?.({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async (): Promise<IteratorResult<string>> => {
        const line = this.queue.shift();
        if (line !== undefined) {
          // EOF arrives while this line is still being handled (the piped-input / Ctrl-D case)
          if (this.queue.length === 0 && this.closeAfterDelivery) queueMicrotask(() => this.close());
          return { value: line, done: false };
        }
        if (this.closed) return { value: undefined, done: true };
        return new Promise((resolve) => (this.waiter = resolve));
      },
    };
  }
}

const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('runReplLoop', () => {
  it('does not prompt after stdin closes while an answer is still pending, and finishes the answer', async () => {
    const rl = new FakeReadline(['what is petstore?']);
    const handled: string[] = [];
    await runReplLoop(rl, async (line) => {
      await tick(); // the slow model answer; EOF lands meanwhile
      handled.push(line);
    });
    expect(handled).toEqual(['what is petstore?']);
    expect(rl.closed).toBe(true);
    expect(rl.prompts).toBe(1); // only the initial prompt, none after close
  });

  it('prompts again after each answer while input is open', async () => {
    const rl = new FakeReadline(['a', 'b'], false);
    const seen: string[] = [];
    const done = runReplLoop(rl, async (line) => {
      seen.push(line);
      if (line === 'b') return 'exit';
    });
    await done;
    expect(seen).toEqual(['a', 'b']);
    expect(rl.prompts).toBe(2); // initial + after 'a'; 'b' exits
    expect(rl.closed).toBe(true); // loop closes the readline on exit
  });

  it('skips blank lines without calling the handler', async () => {
    const rl = new FakeReadline(['', '   ', 'x']);
    const seen: string[] = [];
    await runReplLoop(rl, (line) => void seen.push(line));
    expect(seen).toEqual(['x']);
  });

  it('propagates a handler failure (and still closes the readline)', async () => {
    const rl = new FakeReadline(['boom'], false);
    await expect(
      runReplLoop(rl, () => {
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');
    expect(rl.closed).toBe(true);
  });

  it('handles an already-closed readline (Ctrl-C at the prompt) without throwing', async () => {
    const rl = new FakeReadline([], false);
    rl.close();
    await expect(runReplLoop(rl, () => undefined)).resolves.toBeUndefined();
    expect(rl.prompts).toBe(0);
  });
});
