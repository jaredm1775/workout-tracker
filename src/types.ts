export type Laterality = "bilateral" | "per_side";

export interface Exercise {
  id: string;
  name: string;
  sets: number;
  repMin: number;
  repMax: number;
  restSeconds: number;
  incrementLb: number;
  notes?: string;
  laterality?: Laterality;
  // "topSet": add load once the first working set reaches repMax. Default "allSets".
  progression?: "allSets" | "topSet";
  // Weight may go below zero: negative = machine assistance, positive = added load.
  assisted?: boolean;
  // Swaps offered at the gym. Each logs under its own id; missing fields come from the parent.
  alternatives?: Alternative[];
  // Logged as minutes in the reps field, with no weight. Left out of strength stats.
  cardio?: boolean;
}

export type Alternative = Partial<Omit<Exercise, "alternatives">> & { id: string; name: string };

// Names for exercises and days no longer in the program, so old history still reads well.
export interface Archive {
  days?: Array<{ id: string; name: string; focus?: string }>;
  exercises?: Array<{ id: string; name: string }>;
}

export interface Day {
  id: string;
  name: string;
  focus: string;
  notes?: string;
  // Planned weekday, 0 = Sunday. Days without one only follow the rotation.
  weekday?: number;
  // Short label for calendar cells, e.g. "Pl".
  short?: string;
  exercises: Exercise[];
}

export type PlanPhase = "block" | "deload";

export interface PlanWeek {
  phase: PlanPhase;
  // Block name for training weeks, e.g. "A".
  block?: string;
}

// A dated training cycle: training blocks with reload (deload) weeks between them.
export interface Schedule {
  // First day of week 1, yyyy-MM-dd. Every plan week starts on this weekday.
  start: string;
  // The repeating cycle, week 1 onward.
  weeks: PlanWeek[];
  // One-off weeks just before `start` (shown as week 0), e.g. a reload before the first block.
  leadIn?: PlanWeek[];
  // Start the cycle again after the last week.
  repeat?: boolean;
  // Block name -> program exercise id -> alternative id used for that block.
  blocks?: Record<string, Record<string, string>>;
  rest?: {
    weekdays: number[];
    routine: string[];
  };
  stepGoal?: number;
  // Fewer steps than this counts as a missed day; between this and the goal is partial.
  stepFloor?: number;
}

export interface Program {
  name: string;
  unit: "lb";
  days: Day[];
  // Shows a collapsible note field on each exercise during a workout.
  exerciseNotes?: boolean;
  archive?: Archive;
  schedule?: Schedule;
}

export interface LoggedSet {
  exerciseId: string;
  setIndex: number;
  weight: number;
  reps: number;
  rir?: number;
  restSeconds?: number;
  completedAt: string;
}

export interface Workout {
  id: string;
  profileId: string;
  dayId: string;
  date: string;
  startedAt: string;
  finishedAt?: string;
  sets: LoggedSet[];
  // Program exercise id -> alternative id chosen for this session.
  swaps?: Record<string, string>;
  // Exercise id (as logged) -> note.
  notes?: Record<string, string>;
  // Exercise id (as logged) -> sets added (or removed, if negative) to the program's count this session.
  // Kept on the phone only; the Sheet already gets every logged set.
  extraSets?: Record<string, number>;
  // Reload (deload) session: half the sets, lighter. Ignored when choosing the next weight.
  deload?: boolean;
}

export interface Milestone {
  id: string;
  lift: string;
  target: string;
  done: boolean;
}

export interface Settings {
  activeWorkoutId: string | null;
  restStartedAt: string | null;
  restPrescribed: number | null;
}

export type View = "today" | "workout" | "history" | "calendar" | "progress" | "backup";

export interface SyncConfig {
  url: string;
  token: string;
}

export type SyncOp =
  | { type: "workout"; workout: Workout }
  | { type: "delete"; profileId: string; workoutId: string }
  | { type: "milestones"; profileId: string; state: Record<string, boolean> };

export type SyncQueue = Record<string, { rev: string; op: SyncOp }>;
