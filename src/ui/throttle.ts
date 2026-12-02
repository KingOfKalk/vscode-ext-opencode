// Native views are refreshed at most every 250 ms (SPEC-API-10). The first trigger runs at once;
// triggers inside the interval collapse into one run at its end, so the last state always shows.
// No VS Code API here: the unit tests drive it with fake timers.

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
    const wait = this.last + this.intervalMs - Date.now();
    if (wait <= 0) {
      this.fire();
    } else {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.fire();
      }, wait);
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private fire(): void {
    this.last = Date.now();
    this.run();
  }
}
