import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGNAL_EXIT_CODES, closeWithTimeout, createShutdown, installSignalHandlers } from '../src/shutdown.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('closeWithTimeout', () => {
  it('resolves true when close finishes in time', async () => {
    expect(await closeWithTimeout(async () => undefined, 3000)).toBe(true);
  });

  it('resolves false after the timeout when close hangs', async () => {
    const p = closeWithTimeout(() => new Promise<void>(() => undefined), 3000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toBe(false);
  });

  it('swallows close errors', async () => {
    expect(await closeWithTimeout(async () => Promise.reject(new Error('boom')), 3000)).toBe(true);
  });
});

describe('createShutdown', () => {
  it('closes, then exits with the code', async () => {
    const exit = vi.fn();
    const close = vi.fn(async () => undefined);
    const shutdown = createShutdown({ close, exit });
    shutdown(130);
    expect(close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledExactlyOnceWith(130);
  });

  it('exits after 3s even if close() hangs forever', async () => {
    const exit = vi.fn();
    const shutdown = createShutdown({ close: () => new Promise<void>(() => undefined), exit });
    shutdown(130);
    await vi.advanceTimersByTimeAsync(2999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(130);
  });

  it('a second signal while closing forces an immediate exit', async () => {
    const exit = vi.fn();
    const close = vi.fn(() => new Promise<void>(() => undefined));
    const shutdown = createShutdown({ close, exit });
    shutdown(130);
    expect(exit).not.toHaveBeenCalled();
    shutdown(130); // second Ctrl-C
    expect(exit).toHaveBeenCalledWith(130);
    expect(close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(exit.mock.calls.every(([c]) => c === 130)).toBe(true);
  });

  it('does not exit twice when close finishes after a forced exit', async () => {
    const exit = vi.fn();
    let finish!: () => void;
    const shutdown = createShutdown({ close: () => new Promise<void>((r) => (finish = r)), exit });
    shutdown(143);
    shutdown(143);
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('honours a custom timeout and tolerates a rejecting close', async () => {
    const exit = vi.fn();
    const shutdown = createShutdown({ close: async () => Promise.reject(new Error('x')), exit, timeoutMs: 50 });
    shutdown(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe('installSignalHandlers', () => {
  const fakeProc = () => {
    const handlers = new Map<string, () => void>();
    return {
      handlers,
      on: (sig: string, h: () => void) => {
        handlers.set(sig, h);
      },
    };
  };

  it('maps SIGINT/SIGTERM/SIGHUP to 130/143/129 and runs onSignal first', () => {
    expect(SIGNAL_EXIT_CODES).toEqual({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 });
    const proc = fakeProc();
    const order: string[] = [];
    const shutdown = vi.fn((code: number) => order.push(`shutdown:${code}`));
    installSignalHandlers(proc, shutdown, (sig) => order.push(`signal:${sig}`));
    expect([...proc.handlers.keys()].sort()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM']);
    proc.handlers.get('SIGTERM')?.();
    proc.handlers.get('SIGHUP')?.();
    proc.handlers.get('SIGINT')?.();
    expect(order).toEqual(['signal:SIGTERM', 'shutdown:143', 'signal:SIGHUP', 'shutdown:129', 'signal:SIGINT', 'shutdown:130']);
  });
});
