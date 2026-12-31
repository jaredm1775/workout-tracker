import { describe, expect, it } from "vitest";
import { findDay, programFor } from "./programs";
import { carriedSwaps, nextTargetWeight } from "./progression";
import {
  daysBetween,
  deloadTarget,
  deloadWeight,
  missedSessions,
  nextPlanned,
  planOverview,
  planWeek,
  plannedFor,
  sessionSwaps,
  stepLevel,
} from "./schedule";
import type { Exercise, LoggedSet, Workout } from "./types";

const program = programFor("jared");
const schedule = program.schedule!;

function week(date: string) {
  const info = planWeek(schedule, date)!;
  return { n: info.weekNumber, phase: info.phase, block: info.block, start: info.weekStart };
}

describe("planWeek", () => {
  it("starts with a deload week before Block A", () => {
    expect(planWeek(schedule, "2026-12-21")).toBeNull();
    expect(week("2026-12-22")).toEqual({ n: 0, phase: "deload", block: undefined, start: "2026-12-22" });
    expect(week("2026-12-28")).toMatchObject({ n: 0, phase: "deload" });
  });

  it("follows the 12-week cycle on a Tuesday-start week", () => {
    expect(week("2026-12-29")).toEqual({ n: 1, phase: "block", block: "A", start: "2026-12-29" });
    expect(week("2027-02-01")).toMatchObject({ n: 5, block: "A" });
    expect(week("2027-02-02")).toMatchObject({ n: 6, phase: "deload" });
    expect(week("2027-02-09")).toMatchObject({ n: 7, phase: "block", block: "B" });
    expect(week("2027-03-15")).toMatchObject({ n: 11, block: "B" });
    expect(week("2027-03-16")).toMatchObject({ n: 12, phase: "deload" });
  });

  it("repeats from Block A after week 12", () => {
    const info = planWeek(schedule, "2027-03-23")!;
    expect(info).toMatchObject({ weekNumber: 1, cycle: 1, block: "A", blockStart: "2027-03-23" });
  });

  it("knows where each block began and how many deloads are left", () => {
    expect(planWeek(schedule, "2027-02-20")).toMatchObject({ blockStart: "2027-02-09", deloadsLeft: 1 });
    expect(planWeek(schedule, "2027-01-10")).toMatchObject({ blockStart: "2026-12-29", deloadsLeft: 2 });
  });

  it("counts days across daylight-saving changes", () => {
    expect(daysBetween("2027-03-13", "2027-03-15")).toBe(2);
  });
});

describe("planOverview", () => {
  it("lists the lead-in and all 12 weeks on the first pass", () => {
    const weeks = planOverview(schedule, "2027-01-05");
    expect(weeks).toHaveLength(13);
    expect(weeks[0]).toMatchObject({ weekNumber: 0, weekStart: "2026-12-22" });
    expect(weeks[12]).toMatchObject({ weekNumber: 12, weekStart: "2027-03-16" });
  });

  it("lists only the 12 cycle weeks on a later pass", () => {
    const weeks = planOverview(schedule, "2027-04-01");
    expect(weeks).toHaveLength(12);
    expect(weeks[0].weekStart).toBe("2027-03-23");
  });
});

describe("plannedFor", () => {
  it("maps weekdays to sessions, cardio and rest days", () => {
    const at = (date: string) => {
      const planned = plannedFor(program, date)!;
      return planned.kind === "rest" ? "rest" : `${planned.day.name}${planned.cardio ? "+cardio" : ""}`;
    };
    expect(["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"].map(at)).toEqual([
      "Push",
      "Pull+cardio",
      "Legs",
      "rest",
      "Upper+cardio",
      "Lower",
      "rest",
    ]);
  });
});

describe("deload rules", () => {
  it("takes about 55% (50–60%) of the working weight, rounded to the increment", () => {
    expect(deloadWeight(185, 5)).toBe(100);
    expect(deloadWeight(225, 10)).toBe(120);
    expect(deloadWeight(47.5, 2.5)).toBe(25);
    expect(deloadWeight(5, 5)).toBe(5);
    expect(deloadWeight(-40, 5)).toBe(-40);
    expect(deloadWeight(0, 5)).toBe(0);
    for (const [w, inc] of [[135, 5], [225, 10], [315, 10], [90, 5], [60, 2.5]]) {
      const ratio = deloadWeight(w, inc) / w;
      expect(ratio).toBeGreaterThanOrEqual(0.5);
      expect(ratio).toBeLessThanOrEqual(0.6);
    }
  });

  const squat: Exercise = { id: "back-squat", name: "Back squat", sets: 3, repMin: 3, repMax: 6, restSeconds: 210, incrementLb: 10 };
  const fly: Exercise = { ...squat, id: "fly", progression: "topSet", incrementLb: 5, repMin: 10, repMax: 15 };
  const logged = (id: string, weight: number, reps: number[]): LoggedSet[] =>
    reps.map((r, setIndex) => ({ exerciseId: id, setIndex, weight, reps: r, completedAt: "2026-12-20T10:00:00.000Z" }));
  const training: Workout = {
    id: "t",
    profileId: "jared",
    dayId: "lower",
    date: "2026-12-20",
    startedAt: "2026-12-20T10:00:00.000Z",
    finishedAt: "2026-12-20T11:00:00.000Z",
    sets: [...logged("back-squat", 225, [6, 6, 6]), ...logged("fly", 100, [15, 12])],
  };
  const deload: Workout = {
    ...training,
    id: "r",
    date: "2026-12-27",
    startedAt: "2026-12-27T10:00:00.000Z",
    finishedAt: "2026-12-27T11:00:00.000Z",
    deload: true,
    sets: [...logged("back-squat", 180, [5, 5]), ...logged("fly", 100, [11])],
  };

  it("sets deload targets from the last training session", () => {
    expect(deloadTarget(squat, [training])).toBe(120);
    expect(deloadTarget(fly, [training])).toBe(55);
  });

  it("ignores deload sessions when choosing the next weight after the deload", () => {
    // Newest first, as the app keeps them.
    expect(nextTargetWeight(squat, [deload, training])).toBe(235);
    expect(nextTargetWeight(fly, [deload, training])).toBe(105);
  });
});

describe("sessionSwaps", () => {
  const push = findDay("jared", "push-a")!;
  const done = (date: string, exerciseId: string): Workout => ({
    id: date,
    profileId: "jared",
    dayId: "push-a",
    date,
    startedAt: `${date}T10:00:00.000Z`,
    finishedAt: `${date}T11:00:00.000Z`,
    sets: [{ exerciseId, setIndex: 0, weight: 100, reps: 8, completedAt: `${date}T10:10:00.000Z` }],
  });

  it("applies Block B swaps on the first Push of Block B", () => {
    const swaps = sessionSwaps(program, push, "2027-02-09", undefined, [done("2027-02-02", "incline-smith-press")]);
    expect(swaps).toMatchObject({ "incline-smith-press": "incline-db-press", "flat-machine-press": "flat-db-press", "machine-chest-fly": "cable-fly" });
    // Wrist curl is not in the block map and keeps no swap.
    expect(swaps?.["wrist-curl"]).toBeUndefined();
  });

  it("keeps carried (manual) swaps later in the block", () => {
    const carried = { "incline-smith-press": "incline-machine-press" };
    expect(sessionSwaps(program, push, "2027-02-16", carried, [done("2027-02-09", "incline-db-press")])).toEqual(carried);
  });

  it("returns to Block A lifts when the cycle repeats, keeping unmanaged swaps", () => {
    const carried = { "incline-smith-press": "incline-db-press", "wrist-curl": "cable-wrist-curl" };
    expect(sessionSwaps(program, push, "2027-03-23", carried, [done("2027-03-16", "incline-db-press")])).toEqual({
      "wrist-curl": "cable-wrist-curl",
    });
  });

  it("switches the Pull pulldown to underhand in Block B and back to wide grip in Block A", () => {
    const pull = findDay("jared", "pull-a")!;
    const underhand = { "lat-pulldown-a": "underhand-pulldown" };
    expect(sessionSwaps(program, pull, "2026-12-30", undefined, [])).toBeUndefined();
    expect(sessionSwaps(program, pull, "2027-02-10", undefined, [])).toMatchObject(underhand);
    expect(sessionSwaps(program, pull, "2027-03-24", underhand, [])).toBeUndefined();
  });

  it("keeps old heavy squats from carrying into Lower", () => {
    const lower = findDay("jared", "lower")!;
    const old = { ...done("2026-12-20", "back-squat"), dayId: "lower" };
    expect(carriedSwaps(lower, [old])).toBeUndefined();
    const light = lower.exercises.find((item) => item.id === "light-back-squat")!;
    expect(nextTargetWeight(light, [old])).toBeNull();
    const practiced = { ...old, sets: [0, 1].map((setIndex) => ({ ...old.sets[0], exerciseId: light.id, setIndex, weight: 65, reps: 5 })) };
    expect(nextTargetWeight(light, [practiced])).toBe(65);
  });

  it("only plans block swaps that exist on the exercise", () => {
    const slots = program.days.flatMap((day) => day.exercises);
    for (const map of Object.values(schedule.blocks ?? {})) {
      for (const [slotId, choice] of Object.entries(map)) {
        const slot = slots.find((item) => item.id === slotId);
        expect(slot?.alternatives?.map((item) => item.id), slotId).toContain(choice);
      }
    }
  });

  it("leaves swaps alone during deload weeks", () => {
    const carried = { "incline-smith-press": "incline-db-press" };
    expect(sessionSwaps(program, push, "2027-02-03", carried, [])).toEqual(carried);
  });
});

describe("stepLevel", () => {
  it("grades days against the 10k goal and 7k floor", () => {
    expect([undefined, 3000, 7000, 9999, 10000].map((s) => stepLevel(s, schedule))).toEqual(["none", "low", "partial", "partial", "goal"]);
  });
});

function done(dayId: string, date: string, finished = true): Workout {
  const at = `${date}T18:00:00.000Z`;
  return { id: `${dayId}-${date}`, profileId: "jared", dayId, date, startedAt: at, sets: [], ...(finished ? { finishedAt: at } : {}) };
}

describe("nextPlanned", () => {
  const next = (today: string, workouts: Workout[] = []) => {
    const result = nextPlanned(program, today, workouts);
    return result && [result.day.name, result.date];
  };

  it("is today's session whatever was trained last", () => {
    expect(next("2026-12-31", [done("push-a", "2026-12-29")])).toEqual(["Legs", "2026-12-31"]);
  });

  it("looks ahead on rest days and once today's session is finished", () => {
    expect(next("2027-01-01")).toEqual(["Upper", "2027-01-02"]);
    const legs = plannedFor(program, "2026-12-31");
    const legsId = legs?.kind === "lift" ? legs.day.id : "";
    expect(next("2026-12-31", [done(legsId, "2026-12-31")])).toEqual(["Upper", "2027-01-02"]);
    expect(next("2026-12-31", [done(legsId, "2026-12-31", false)])).toEqual(["Legs", "2026-12-31"]);
  });

  it("is null for a program without weekdays", () => {
    expect(nextPlanned(programFor("wendy"), "2026-12-31", [])).toBeNull();
  });
});

describe("missedSessions", () => {
  const missed = (today: string, workouts: Workout[] = []) =>
    missedSessions(program, today, workouts).map((item) => `${item.day.name} ${item.date}`);

  it("lists earlier sessions this plan week, not today's", () => {
    expect(missed("2026-12-31")).toEqual(["Push 2026-12-29", "Pull 2026-12-30"]);
    expect(missed("2026-12-29")).toEqual([]);
  });

  it("clears a session made up later in the week, but not one from last week or unfinished", () => {
    expect(missed("2026-12-31", [done("push-a", "2026-12-30")])).toEqual(["Pull 2026-12-30"]);
    expect(missed("2026-12-30", [done("push-a", "2026-12-28")])).toEqual(["Push 2026-12-29"]);
    expect(missed("2026-12-30", [done("push-a", "2026-12-30", false)])).toEqual(["Push 2026-12-29"]);
  });

  it("starts fresh on Tuesday and stays empty outside the plan", () => {
    expect(missed("2027-01-05")).toEqual([]);
    expect(missed("2026-12-18")).toEqual([]);
    expect(missedSessions(programFor("wendy"), "2026-12-31", [])).toEqual([]);
  });
});
