import { describe, expect, it } from "vitest";
import { restAlert, restNeedsScreen, ScreenLock } from "./timer";

describe("restAlert", () => {
  it("alerts once, when rest reaches zero", () => {
    expect(restAlert(1, false)).toBe("none");
    expect(restAlert(0, false)).toBe("full");
    expect(restAlert(0, true)).toBe("none");
  });

  it("only flashes when rest ended while the app was away", () => {
    expect(restAlert(-60, false)).toBe("flash");
  });
});

describe("restNeedsScreen", () => {
  it("covers rest and a short overrun, not a workout left open", () => {
    const rest = { startedAt: 0, prescribed: 90 };
    expect(restNeedsScreen(null)).toBe(false);
    expect(restNeedsScreen(rest, 60_000)).toBe(true);
    expect(restNeedsScreen(rest, 5 * 60_000)).toBe(true);
    expect(restNeedsScreen(rest, 60 * 60_000)).toBe(false);
  });
});

function fakeLocks() {
  const locks: { released: boolean; release: () => Promise<void> }[] = [];
  const request = async () => {
    const lock = {
      released: false,
      release: async () => {
        lock.released = true;
      },
    };
    locks.push(lock);
    return lock;
  };
  return { locks, request, held: () => locks.filter((lock) => !lock.released).length };
}

describe("ScreenLock", () => {
  it("doesn't stack locks between sets", async () => {
    const fake = fakeLocks();
    const lock = new ScreenLock(fake.request);
    await Promise.all([lock.hold(), lock.hold(), lock.hold()]);
    await lock.hold();
    expect(fake.locks).toHaveLength(1);
  });

  it("takes the lock back after the browser drops it", async () => {
    const fake = fakeLocks();
    const lock = new ScreenLock(fake.request);
    await lock.hold();
    fake.locks[0].released = true;
    await lock.hold();
    expect(fake.held()).toBe(1);
  });

  it("releases when rest ends, even while a request is under way", async () => {
    const fake = fakeLocks();
    const lock = new ScreenLock(fake.request);
    await lock.hold();
    await lock.release();
    expect(fake.held()).toBe(0);
    const pending = lock.hold();
    await lock.release();
    await pending;
    expect(fake.held()).toBe(0);
  });

  it("tries again after a refused request", async () => {
    const fake = fakeLocks();
    let refuse = true;
    const lock = new ScreenLock(() => (refuse ? Promise.reject(new Error("NotAllowedError")) : fake.request()));
    await lock.hold();
    refuse = false;
    await lock.hold();
    expect(fake.held()).toBe(1);
  });
});
