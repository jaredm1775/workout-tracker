import { formatDateKey, parseDateKey } from "./calendar";
import { lastWorkingSets } from "./progression";
import type { Day, Exercise, PlanPhase, Program, Schedule, Workout } from "./types";

// The dated training plan: training blocks with reload (deload) weeks between them.
// Week numbers count 1..N through the cycle; lead-in weeks before the cycle are week 0.

export interface PlanWeekInfo {
  // 0 for lead-in weeks, then 1..totalWeeks.
  weekNumber: number;
  totalWeeks: number;
  // Which pass through the cycle (0 = first). -1 for lead-in weeks.
  cycle: number;
  phase: PlanPhase;
  block?: string;
  weekStart: string;
  weekEnd: string;
  // First day of the run of weeks in this same block, for training weeks.
  blockStart?: string;
  // Reload weeks still to come in this pass, not counting this week.
  reloadsLeft: number;
}

export interface PlannedLift {
  kind: "lift";
  day: Day;
  cardio: boolean;
}

export interface PlannedRest {
  kind: "rest";
}

export type Planned = PlannedLift | PlannedRest;

export const DEFAULT_STEP_GOAL = 10_000;
export const DEFAULT_STEP_FLOOR = 7_000;

export function addDays(dateKey: string, days: number): string {
  const date = parseDateKey(dateKey);
  date.setDate(date.getDate() + days);
  return formatDateKey(date);
}

// Whole days from a to b, safe across daylight-saving changes.
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

function leadIn(schedule: Schedule): number {
  return schedule.leadIn?.length ?? 0;
}

// Plan week for a date, or null outside the plan.
export function planWeek(schedule: Schedule | undefined, dateKey: string): PlanWeekInfo | null {
  if (!schedule?.weeks.length) return null;
  const firstDay = addDays(schedule.start, -7 * leadIn(schedule));
  const offset = daysBetween(firstDay, dateKey);
  if (offset < 0) return null;
  const index = Math.floor(offset / 7);
  const weekStart = addDays(firstDay, index * 7);
  const weekEnd = addDays(weekStart, 6);
  const total = schedule.weeks.length;
  if (index < leadIn(schedule)) {
    const week = schedule.leadIn![index];
    return {
      weekNumber: 0,
      totalWeeks: total,
      cycle: -1,
      phase: week.phase,
      block: week.block,
      weekStart,
      weekEnd,
      reloadsLeft: schedule.weeks.filter((item) => item.phase === "deload").length,
    };
  }
  const inCycle = index - leadIn(schedule);
  if (inCycle >= total && !schedule.repeat) return null;
  const cycle = Math.floor(inCycle / total);
  const position = inCycle % total;
  const week = schedule.weeks[position];
  let blockStart: string | undefined;
  if (week.phase === "block") {
    let first = position;
    while (first > 0 && schedule.weeks[first - 1].phase === "block" && schedule.weeks[first - 1].block === week.block) {
      first -= 1;
    }
    blockStart = addDays(weekStart, -7 * (position - first));
  }
  return {
    weekNumber: position + 1,
    totalWeeks: total,
    cycle,
    phase: week.phase,
    block: week.block,
    weekStart,
    weekEnd,
    blockStart,
    reloadsLeft: schedule.weeks.slice(position + 1).filter((item) => item.phase === "deload").length,
  };
}

// Every week of the pass through the cycle that contains `dateKey` (lead-in included on the first pass).
export function planOverview(schedule: Schedule | undefined, dateKey: string): PlanWeekInfo[] {
  if (!schedule?.weeks.length) return [];
  const current = planWeek(schedule, dateKey);
  const cycle = current && current.cycle > 0 ? current.cycle : 0;
  const cycleStart = addDays(schedule.start, cycle * schedule.weeks.length * 7);
  const firstDay = cycle === 0 ? addDays(schedule.start, -7 * leadIn(schedule)) : cycleStart;
  const count = (cycle === 0 ? leadIn(schedule) : 0) + schedule.weeks.length;
  return Array.from({ length: count }, (_, i) => planWeek(schedule, addDays(firstDay, i * 7))!);
}

export function isRestWeekday(schedule: Schedule | undefined, dateKey: string): boolean {
  return Boolean(schedule?.rest?.weekdays.includes(parseDateKey(dateKey).getDay()));
}

// What the plan has on a date, or null when the plan says nothing for that weekday.
export function plannedFor(program: Program, dateKey: string): Planned | null {
  const weekday = parseDateKey(dateKey).getDay();
  if (isRestWeekday(program.schedule, dateKey)) return { kind: "rest" };
  const day = program.days.find((item) => item.weekday === weekday);
  if (!day) return null;
  return { kind: "lift", day, cardio: day.exercises.some((exercise) => exercise.cardio) };
}

// Reload weeks keep half the sets, rounded up, and never fewer than one.
export function deloadSets(sets: number): number {
  return Math.max(1, Math.ceil(sets / 2));
}

export const DELOAD_LOAD = 0.8;

// About 80% of a working weight, rounded to the lift's increment. Assisted (negative) and zero weights stay put.
export function deloadWeight(weight: number, incrementLb: number): number {
  if (weight <= 0) return weight;
  const step = incrementLb > 0 ? incrementLb : 2.5;
  return Math.round((weight * DELOAD_LOAD) / step) * step;
}

// Starting weight in a reload session. Strength lifts (every-set progression) drop to ~80%;
// size lifts keep their last top-set weight and simply stop 2–3 reps short of failure.
export function deloadTarget(exercise: Exercise, workouts: Workout[]): number | null {
  const sets = lastWorkingSets(workouts, exercise.id);
  if (!sets.length) return null;
  if (exercise.cardio) return 0;
  if (exercise.progression === "topSet") return sets[0].weight;
  return deloadWeight(sets[sets.length - 1].weight, exercise.incrementLb);
}

// Swaps to open a session with. On the first session of a day in a new block, that block's
// planned swaps replace whatever was carried over (a block without a map returns slots to the
// program lift). Later sessions in the block keep carrying the last choice, so manual swaps stick.
export function sessionSwaps(
  program: Program,
  day: Day,
  dateKey: string,
  carried: Record<string, string> | undefined,
  workouts: Workout[],
): Record<string, string> | undefined {
  const schedule = program.schedule;
  const week = planWeek(schedule, dateKey);
  if (!schedule?.blocks || !week || week.phase !== "block" || !week.blockStart) return carried;
  const alreadyTrained = workouts.some(
    (workout) => workout.finishedAt && workout.dayId === day.id && workout.date >= week.blockStart! && workout.date <= dateKey,
  );
  if (alreadyTrained) return carried;
  const planned = schedule.blocks[week.block ?? ""] ?? {};
  const managed = new Set(Object.values(schedule.blocks).flatMap((map) => Object.keys(map)));
  const swaps = { ...carried };
  for (const slot of day.exercises) {
    if (!managed.has(slot.id)) continue;
    const choice = planned[slot.id];
    if (choice && slot.alternatives?.some((item) => item.id === choice)) swaps[slot.id] = choice;
    else delete swaps[slot.id];
  }
  return Object.keys(swaps).length ? swaps : undefined;
}

export function isCardioWorkout(workout: Workout, isCardio: (exerciseId: string) => boolean): boolean {
  return workout.sets.some((set) => isCardio(set.exerciseId));
}

export function cardioMinutes(workout: Workout, isCardio: (exerciseId: string) => boolean): number {
  return workout.sets.filter((set) => isCardio(set.exerciseId)).reduce((sum, set) => sum + set.reps, 0);
}

export type StepLevel = "goal" | "partial" | "low" | "none";

export function stepLevel(steps: number | undefined, schedule: Schedule | undefined): StepLevel {
  if (steps == null) return "none";
  if (steps >= (schedule?.stepGoal ?? DEFAULT_STEP_GOAL)) return "goal";
  if (steps >= (schedule?.stepFloor ?? DEFAULT_STEP_FLOOR)) return "partial";
  return "low";
}
