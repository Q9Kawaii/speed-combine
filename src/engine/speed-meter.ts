/** Average speed over a short sliding window. */
export class SpeedMeter {
  private samples: { at: number; bytes: number }[] = [];
  private readonly startedAt = performance.now();

  constructor(private readonly windowMs = 3000) {}

  add(bytes: number): void {
    const now = performance.now();
    const last = this.samples.at(-1);
    if (last && now - last.at < 100) last.bytes += bytes;
    else this.samples.push({ at: now, bytes });
    this.trim(now);
  }

  /** Bytes per second. */
  get speed(): number {
    const now = performance.now();
    this.trim(now);
    const total = this.samples.reduce((sum, s) => sum + s.bytes, 0);
    const span = Math.min(this.windowMs, Math.max(250, now - this.startedAt));
    return (total * 1000) / span;
  }

  private trim(now: number): void {
    while (this.samples[0] && now - this.samples[0].at > this.windowMs) this.samples.shift();
  }
}
