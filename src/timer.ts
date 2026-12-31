export interface RestTimerState {
  startedAt: number;
  prescribed: number;
}

export function remainingSeconds(state: RestTimerState, now = Date.now()): number {
  const elapsed = Math.floor((now - state.startedAt) / 1000);
  return state.prescribed - elapsed;
}

export function elapsedSeconds(startedAt: number, now = Date.now()): number {
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

export function formatClock(totalSeconds: number): string {
  const sign = totalSeconds < 0 ? "+" : "";
  const abs = Math.abs(totalSeconds);
  const hours = Math.floor(abs / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const seconds = abs % 60;
  if (hours > 0) {
    return `${sign}${hours}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
  }
  return `${sign}${minutes}:${seconds.toString().padStart(2, "0")}`;
}

// What to do when rest hits zero. A rest that ended a while ago (the app was in the background)
// only flashes, since a late chime would be misleading.
export type RestAlert = "none" | "flash" | "full";
const LATE_ALERT_SECONDS = 5;

export function restAlert(left: number, alreadyAlerted: boolean): RestAlert {
  if (left > 0 || alreadyAlerted) return "none";
  return left >= -LATE_ALERT_SECONDS ? "full" : "flash";
}

// Rest this far past its target means the workout was probably left open, so let the screen sleep.
const STALE_REST_SECONDS = 10 * 60;

export function restNeedsScreen(state: RestTimerState | null, now = Date.now()): boolean {
  return state != null && remainingSeconds(state, now) > -STALE_REST_SECONDS;
}

type LockSentinel = Pick<WakeLockSentinel, "released" | "release">;

// Keeps at most one screen lock. The browser drops the lock whenever the app is hidden,
// so call hold() again on return; it does nothing while a lock is still held.
export class ScreenLock {
  private wanted = false;
  private sentinel: LockSentinel | null = null;
  private pending: Promise<void> | null = null;

  constructor(private readonly request: () => Promise<LockSentinel | null> = requestWakeLock) {}

  async hold(): Promise<void> {
    this.wanted = true;
    // A request already under way may fail if the app was hidden meanwhile, so check again after it.
    if (this.pending) await this.pending;
    if (!this.wanted || (this.sentinel && !this.sentinel.released)) return;
    if (this.pending) return this.pending;
    this.pending = this.acquire();
    return this.pending;
  }

  async release(): Promise<void> {
    this.wanted = false;
    const held = this.sentinel;
    this.sentinel = null;
    await held?.release().catch(() => undefined);
  }

  private async acquire(): Promise<void> {
    const lock = await this.request().catch(() => null);
    this.pending = null;
    // Rest may have ended while the request was under way.
    if (this.wanted) this.sentinel = lock;
    else await lock?.release().catch(() => undefined);
  }
}

async function requestWakeLock(): Promise<WakeLockSentinel | null> {
  if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return null;
  return navigator.wakeLock.request("screen");
}

export function vibrateDone(): void {
  try {
    navigator.vibrate?.([200, 80, 200]);
  } catch {
    /* ignore */
  }
}
