export class LoginCancelled extends Error {
  override name = "LoginCancelled";
}

export class LoginSkipped extends LoginCancelled {
  override name = "LoginSkipped";
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbortError = () => signal?.reason ?? new LoginCancelled("任务已取消。"),
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(onAbortError());
    const detach = () => signal.removeEventListener("abort", abort);
    promise.then(
      (value) => { detach(); resolve(value); },
      (error: unknown) => { detach(); reject(error); },
    );
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout>;
  const wait = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  return raceWithAbort(wait, signal).finally(() => clearTimeout(timer));
}

export class AsyncMutex {
  private tail = Promise.resolve();
  private count = 0;

  get locked(): boolean {
    return this.count > 0;
  }

  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    this.count++;
    await previous;
    try {
      return await fn();
    } finally {
      this.count--;
      release();
    }
  }
}
