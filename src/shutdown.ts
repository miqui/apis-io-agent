/** Exit codes for termination signals (128 + signal number). */
export const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

export const SHUTDOWN_TIMEOUT_MS = 3000;

/**
 * Runs `close()` but gives up after `timeoutMs` so a hung disconnect can never keep the process alive.
 * Never rejects. Resolves `true` if close finished (or failed) in time, `false` on timeout.
 */
export async function closeWithTimeout(close: () => Promise<void>, timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const closed = (async () => close())().then(
      () => true as const,
      () => true as const, // a failing disconnect is not worth blocking exit for
    );
  try {
    return await Promise.race([closed, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ShutdownDeps {
  close: () => Promise<void>;
  exit: (code: number) => void;
  timeoutMs?: number;
}

/**
 * Builds the `shutdown(code)` function used by signal handlers. The first call closes resources (bounded by
 * a timeout) and then exits. A second call while that is in progress (e.g. a second Ctrl-C) exits immediately.
 * `exit` is invoked at most once.
 */
export function createShutdown({ close, exit, timeoutMs = SHUTDOWN_TIMEOUT_MS }: ShutdownDeps): (code: number) => void {
  let closing = false;
  let exited = false;
  const exitOnce = (code: number): void => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  return (code) => {
    if (closing) {
      exitOnce(code); // forced: do not wait for close any longer
      return;
    }
    closing = true;
    void closeWithTimeout(close, timeoutMs).then(() => exitOnce(code));
  };
}

/** Subscribes `shutdown` to SIGINT/SIGTERM/SIGHUP. `onSignal` runs first (e.g. to abort the in-flight question). */
export function installSignalHandlers(
  proc: { on: (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP', handler: () => void) => unknown },
  shutdown: (code: number) => void,
  onSignal?: (signal: keyof typeof SIGNAL_EXIT_CODES) => void,
): void {
  for (const signal of Object.keys(SIGNAL_EXIT_CODES) as (keyof typeof SIGNAL_EXIT_CODES)[]) {
    proc.on(signal, () => {
      onSignal?.(signal);
      shutdown(SIGNAL_EXIT_CODES[signal]);
    });
  }
}
