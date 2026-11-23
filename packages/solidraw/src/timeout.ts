/**
 * Reject after `ms` unless `promise` settles first. Cleanup paths use it to
 * bound a close that Playwright or Vite could otherwise leave pending, so the
 * CLI always reaches its exit code.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string | (() => string)): Promise<T> {
  // The loser of the race may still reject later; keep that from surfacing as
  // an unhandled rejection.
  void promise.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(typeof message === "function" ? message() : message));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
