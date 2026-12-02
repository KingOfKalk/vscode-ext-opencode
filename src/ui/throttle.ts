// Native views are refreshed at most every 250 ms (SPEC-API-10). The first trigger runs at once;
// triggers inside the interval collapse into one run at its end, so the last state always shows.
// It measures with the monotonic `performance.now()`: a change of the wall clock (NTP, sleep) neither
// holds a refresh back nor lets a burst through. No VS Code API here: the unit tests drive it with
// fake timers.

/** SPEC-API-10: the interval of native views. */
export const REFRESH_INTERVAL_MS = 250;

export class Throttle {
  private last = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly run: () => void,
    private readonly intervalMs: number = REFRESH_INTERVAL_MS,
  ) {}

  trigger(): void {
    if (this.disposed || this.timer !== undefined) return;
    const wait = this.last + this.intervalMs - performance.now();
    if (wait <= 0) {
      this.fire();
    } else {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.fire();
      }, wait);
    }
  }

  /** Runs now, interval or not; a run that waits for the end of the interval is dropped. */
  flush(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.fire();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private fire(): void {
    this.last = performance.now();
    this.run();
  }
}
