import {
  finishedWorkoutsByDate,
  formatDateKey,
  formatMonthTitle,
  formatWeekRange,
  monthCells,
  parseDateKey,
  shiftMonth,
  uniqueFinishedDates,
  weekDates,
  WEEKDAY_LETTERS,
} from "./calendar";
import {
  deleteWorkout,
  exportBackup,
  getMilestoneState,
  getSettings,
  getSteps,
  getStretchState,
  getSyncConfig,
  getWorkout,
  importBackup,
  listWorkouts,
  mergeMilestones,
  requestPersistentStorage,
  saveMilestoneState,
  saveSettings,
  saveStretchState,
  saveWorkout,
  validateBackup,
  type RestoreResult,
} from "./db";
import { alertRestOver, hideRestFlash, unlockSound } from "./alert";
import { profileById, PROFILES, resolveProfileId } from "./profiles";
import { columnChart, lineChart } from "./charts";
import { dayLabel, exerciseName, findExercise, milestoneCatalog, programFor } from "./programs";
import {
  dayStreak,
  exerciseSummaries,
  liftSeries,
  weeklyBuckets,
  weekStartKey,
  workoutsSince,
  type LiftPoint,
  type Streak,
} from "./stats";
import {
  carriedSwaps,
  formatLastSession,
  isLateFinish,
  lastNote,
  lastSetAt,
  lastWeight,
  lastWorkingSets,
  newId,
  nextTargetWeight,
  suggestedDayId,
  suggestedFinishAt,
  swappedExercise,
  todayDate,
} from "./progression";
import {
  addDays,
  cardioMinutes,
  deloadTarget,
  missedSessions,
  nextPlanned,
  planOverview,
  planWeek,
  plannedFor,
  sessionSwaps,
  stepLevel,
  DEFAULT_STEP_GOAL,
  type PlanWeekInfo,
} from "./schedule";
import {
  elapsedSeconds,
  formatClock,
  remainingSeconds,
  restAlert,
  restNeedsScreen,
  ScreenLock,
  type RestTimerState,
} from "./timer";
import {
  connectSheet,
  disconnectSheet,
  flushNow,
  onSyncChange,
  parseSetupHash,
  pullSteps,
  resendEverything,
  restoreFromSheet,
  scheduleSync,
  setupLink,
  startSyncLoop,
  stepsShortcutUrl,
  syncState,
  type SyncState,
} from "./sync";
import type { Day, Exercise, LoggedSet, Milestone, Program, Settings, SyncConfig, View, Workout } from "./types";
import "./styles.css";

const rootEl = document.querySelector<HTMLDivElement>("#app");
if (!rootEl) throw new Error("Missing #app");
const root = rootEl;

interface DraftSet {
  weight: number;
  reps: number;
}

let profileId = resolveProfileId();
let view: View = "today";
let settings: Settings;
let workouts: Workout[] = [];
let activeWorkout: Workout | null = null;
let drafts: Record<string, DraftSet> = {};
// Draft keys the user edited by hand; logging a set carries its weight only into untouched later sets.
let touchedDrafts = new Set<string>();
let rest: RestTimerState | null = null;
const screenLock = new ScreenLock();
// The rest (by start time) that has already alerted. Kept for the browser session, so an iOS reload doesn't alert twice.
const ALERTED_KEY = "workout-tracker:rest-alerted";
let alertedRest = readAlertedRest();
// The date the current screen was drawn for, to redraw after midnight.
let renderedDate = "";
let timerHandle = 0;
const now = new Date();
let calendarYear = now.getFullYear();
let calendarMonth = now.getMonth();
let selectedCalendarDate = todayDate();
let milestones: Milestone[] = [];
// Explicit open/closed choices per exercise; without one, a card closes once every set is logged.
let collapsedOverride: Record<string, boolean> = {};
// Exercise note fields expanded for editing; all start collapsed.
let openNotes = new Set<string>();
let syncConfig: SyncConfig | null = null;
let syncMessage = "";
// Daily step totals from Apple Health (via the iPhone Shortcut and the Sheet), cached on the phone.
let steps: Record<string, number> = {};
let stepsPulledAt = 0;
// Rest-day stretch checklist ticks per date.
let stretchDone: Record<string, number[]> = {};
let planOpen = false;
let shortcutUrl = "";
// Status line inside the Steps card (kept apart from the Sheet sync message so it's seen).
let stepsMessage = "";
let shortcutLoading = false;
let progressRange = 12;
let progressExercise: string | null = null;
let progressMetric: "e1rm" | "top" = "e1rm";

function currentProgram(): Program {
  return programFor(profileId);
}

function days(): Day[] {
  return currentProgram().days;
}

function draftKey(exerciseId: string, setIndex: number): string {
  return `${exerciseId}:${setIndex}`;
}

function dayById(id: string): Day | undefined {
  return days().find((day) => day.id === id);
}

function exerciseById(id: string): Exercise | undefined {
  return findExercise(profileId, id);
}

// The active day's exercises as they will be logged, with this session's swaps applied.
function sessionExercises(): Exercise[] {
  if (!activeWorkout) return [];
  const swaps = activeWorkout.swaps;
  return (dayById(activeWorkout.dayId)?.exercises ?? []).map((slot) => swappedExercise(slot, swaps));
}

// Sets the plan calls for today. Deload sessions keep every set; only the weight drops.
function plannedSets(exercise: Exercise): number {
  return exercise.sets;
}

// The planned set count plus this session's added or removed sets, never hiding a logged set.
function setCount(exercise: Exercise): number {
  const extra = activeWorkout?.extraSets?.[exercise.id] ?? 0;
  const highestLogged = Math.max(
    0,
    ...(activeWorkout?.sets.filter((set) => set.exerciseId === exercise.id).map((set) => set.setIndex + 1) ?? []),
  );
  return Math.max(1, plannedSets(exercise) + extra, highestLogged);
}

function sessionElapsed(): number {
  if (!activeWorkout) return 0;
  return elapsedSeconds(Date.parse(activeWorkout.startedAt));
}

function readAlertedRest(): number {
  try {
    return Number(sessionStorage.getItem(ALERTED_KEY)) || 0;
  } catch {
    return 0;
  }
}

function setAlertedRest(startedAt: number): void {
  alertedRest = startedAt;
  try {
    sessionStorage.setItem(ALERTED_KEY, String(startedAt));
  } catch {
    /* private mode */
  }
}

// Holds the screen on during rest and lets it sleep otherwise.
function syncScreenLock(): void {
  if (activeWorkout && restNeedsScreen(rest)) void screenLock.hold();
  else void screenLock.release();
}

// Runs every second and whenever the app comes back to the screen.
function tick(): void {
  if (document.visibilityState !== "visible") return;
  if ((view === "today" || view === "calendar") && renderedDate !== todayDate()) render();
  else updateClocks();
}

function updateClocks(): void {
  const sessionEl = root.querySelector("[data-session-clock]");
  if (sessionEl && activeWorkout) {
    sessionEl.textContent = formatClock(sessionElapsed());
  }
  if (!rest) return;
  const left = remainingSeconds(rest);
  const alert = document.visibilityState === "visible" ? restAlert(left, alertedRest === rest.startedAt) : "none";
  if (alert !== "none") {
    setAlertedRest(rest.startedAt);
    alertRestOver(alert);
  }
  const restEl = root.querySelector("[data-rest-clock]");
  if (restEl) {
    restEl.textContent = formatClock(left);
    restEl.classList.toggle("over", left < 0);
  }
}

async function refresh(): Promise<void> {
  profileId = resolveProfileId();
  settings = await getSettings(profileId);
  workouts = await listWorkouts(profileId);
  milestones = mergeMilestones(milestoneCatalog(profileId), await getMilestoneState(profileId));
  syncConfig = await getSyncConfig();
  steps = await getSteps(profileId);
  stretchDone = await getStretchState(profileId);
  if (settings.activeWorkoutId) {
    activeWorkout = (await getWorkout(profileId, settings.activeWorkoutId)) ?? null;
    if (!activeWorkout) {
      settings.activeWorkoutId = null;
      await saveSettings(profileId, settings);
    }
  } else {
    activeWorkout = null;
  }
  if (settings.restStartedAt && settings.restPrescribed != null) {
    rest = {
      startedAt: Date.parse(settings.restStartedAt),
      prescribed: settings.restPrescribed,
    };
  } else {
    rest = null;
  }
  syncScreenLock();
  seedDrafts();
}

// The weight to open a set with: ~55% in a deload session, otherwise the normal progression.
function sessionTarget(exercise: Exercise): number | null {
  if (exercise.cardio) return 0;
  return activeWorkout?.deload ? deloadTarget(exercise, workouts) : nextTargetWeight(exercise, workouts);
}

function seedDrafts(): void {
  if (!activeWorkout) return;
  for (const exercise of sessionExercises()) {
    const suggested = sessionTarget(exercise) ?? lastWeight(workouts, exercise.id) ?? 0;
    for (let i = 0; i < setCount(exercise); i += 1) {
      const logged = activeWorkout.sets.find(
        (set) => set.exerciseId === exercise.id && set.setIndex === i,
      );
      drafts[draftKey(exercise.id, i)] = {
        weight: logged?.weight ?? suggested,
        reps: logged?.reps ?? exercise.repMin,
      };
    }
  }
}

async function persistRest(): Promise<void> {
  settings.restStartedAt = rest ? new Date(rest.startedAt).toISOString() : null;
  settings.restPrescribed = rest?.prescribed ?? null;
  await saveSettings(profileId, settings);
}

async function startRest(prescribed: number): Promise<void> {
  rest = { startedAt: Date.now(), prescribed };
  hideRestFlash();
  syncScreenLock();
  await persistRest();
  render();
}

async function clearRest(): Promise<void> {
  rest = null;
  hideRestFlash();
  syncScreenLock();
  await persistRest();
}

function restForNextSet(): number | undefined {
  if (!settings.restStartedAt) return undefined;
  return elapsedSeconds(Date.parse(settings.restStartedAt));
}

async function startWorkout(dayId: string): Promise<void> {
  const day = dayById(dayId);
  const date = todayDate();
  const swaps = day ? sessionSwaps(currentProgram(), day, date, carriedSwaps(day, workouts), workouts) : undefined;
  const deload = planWeek(currentProgram().schedule, date)?.phase === "deload";
  const workout: Workout = {
    id: newId(),
    profileId,
    dayId,
    date,
    startedAt: new Date().toISOString(),
    sets: [],
    ...(swaps ? { swaps } : {}),
    ...(deload ? { deload } : {}),
  };
  activeWorkout = workout;
  settings.activeWorkoutId = workout.id;
  collapsedOverride = {};
  openNotes = new Set();
  touchedDrafts = new Set();
  await saveWorkout(workout);
  await saveSettings(profileId, settings);
  scheduleSync();
  workouts = [workout, ...workouts.filter((item) => item.id !== workout.id)];
  seedDrafts();
  view = "workout";
  render();
}

async function resumeWorkout(): Promise<void> {
  if (!activeWorkout) return;
  view = "workout";
  render();
}

async function completeSet(exercise: Exercise, setIndex: number): Promise<void> {
  if (!activeWorkout) return;
  const draft = drafts[draftKey(exercise.id, setIndex)];
  const existing = activeWorkout.sets.find(
    (set) => set.exerciseId === exercise.id && set.setIndex === setIndex,
  );
  const logged = {
    exerciseId: exercise.id,
    setIndex,
    weight: draft.weight,
    reps: draft.reps,
    restSeconds: existing?.restSeconds ?? restForNextSet(),
    completedAt: new Date().toISOString(),
  };
  activeWorkout.sets = [
    ...activeWorkout.sets.filter((set) => !(set.exerciseId === exercise.id && set.setIndex === setIndex)),
    logged,
  ];
  for (let i = setIndex + 1; i < setCount(exercise); i += 1) {
    const key = draftKey(exercise.id, i);
    const alreadyLogged = activeWorkout.sets.some((set) => set.exerciseId === exercise.id && set.setIndex === i);
    if (!alreadyLogged && !touchedDrafts.has(key) && drafts[key]) drafts[key].weight = draft.weight;
  }
  await saveWorkout(activeWorkout);
  scheduleSync();
  if (exercise.cardio || exercise.restSeconds <= 0) {
    render();
    return;
  }
  await startRest(exercise.restSeconds);
}

// Switches the session between normal and deload sets, e.g. when joints feel beat up mid-block.
async function toggleDeload(): Promise<void> {
  if (!activeWorkout) return;
  if (activeWorkout.deload) delete activeWorkout.deload;
  else activeWorkout.deload = true;
  activeWorkout.extraSets = undefined;
  await saveWorkout(activeWorkout);
  scheduleSync();
  for (const exercise of sessionExercises()) {
    for (let i = 0; i < setCount(exercise); i += 1) {
      const key = draftKey(exercise.id, i);
      const logged = activeWorkout.sets.some((set) => set.exerciseId === exercise.id && set.setIndex === i);
      if (!logged && !touchedDrafts.has(key)) delete drafts[key];
    }
  }
  seedDraftsMissing();
  render();
}

// Seeds only drafts that don't exist yet, keeping anything typed by hand.
function seedDraftsMissing(): void {
  const kept = drafts;
  seedDrafts();
  drafts = { ...drafts, ...kept };
}

// Adds a set (copying the last set's draft) or removes the last one if it isn't logged yet.
async function changeSetCount(exercise: Exercise, delta: number): Promise<void> {
  if (!activeWorkout) return;
  const count = setCount(exercise);
  if (delta < 0 && (count <= 1 || activeWorkout.sets.some((set) => set.exerciseId === exercise.id && set.setIndex === count - 1))) {
    return;
  }
  const extraSets = { ...activeWorkout.extraSets };
  extraSets[exercise.id] = count + delta - plannedSets(exercise);
  if (!extraSets[exercise.id]) delete extraSets[exercise.id];
  activeWorkout.extraSets = extraSets;
  if (delta > 0) {
    const previous = drafts[draftKey(exercise.id, count - 1)];
    drafts[draftKey(exercise.id, count)] = previous ? { ...previous } : { weight: 0, reps: exercise.repMin };
  }
  collapsedOverride[exercise.id] = false;
  await saveWorkout(activeWorkout);
  render();
}

async function swapExercise(slotId: string, choiceId: string): Promise<void> {
  if (!activeWorkout) return;
  const swaps = { ...activeWorkout.swaps };
  if (choiceId === slotId) delete swaps[slotId];
  else swaps[slotId] = choiceId;
  activeWorkout.swaps = swaps;
  await saveWorkout(activeWorkout);
  scheduleSync();
  seedDrafts();
  render();
}

async function saveNotes(): Promise<void> {
  if (!activeWorkout?.notes) return;
  const notes = Object.fromEntries(Object.entries(activeWorkout.notes).filter(([, text]) => text.trim()));
  activeWorkout.notes = notes;
  await saveWorkout(activeWorkout);
  scheduleSync();
}

function growNote(field: HTMLTextAreaElement): void {
  field.style.height = "auto";
  field.style.height = `${field.scrollHeight}px`;
}

async function finishWorkout(): Promise<void> {
  if (!activeWorkout) return;
  const now = new Date().toISOString();
  const suggested = suggestedFinishAt(activeWorkout);
  let finishedAt = now;
  if (suggested && isLateFinish(activeWorkout, now)) {
    const useSuggested = confirm(
      `Your last set was at ${timeLabel(lastSetAt(activeWorkout) ?? suggested)}. Finish the workout at ${timeLabel(suggested)} instead of now?\n\nOK uses ${timeLabel(suggested)}. Cancel uses the current time.`,
    );
    if (useSuggested) finishedAt = suggested;
  }
  activeWorkout.finishedAt = finishedAt;
  await saveWorkout(activeWorkout);
  scheduleSync(0);
  settings.activeWorkoutId = null;
  await saveSettings(profileId, settings);
  await clearRest();
  activeWorkout = null;
  view = "today";
  workouts = await listWorkouts(profileId);
  render();
}

async function clearActiveSession(): Promise<void> {
  settings.activeWorkoutId = null;
  await saveSettings(profileId, settings);
  await clearRest();
  activeWorkout = null;
  drafts = {};
  workouts = await listWorkouts(profileId);
}

async function cancelWorkout(): Promise<void> {
  if (!activeWorkout) return;
  if (!confirm("Discard this workout? It will not be saved.")) return;
  await deleteWorkout(activeWorkout.id);
  scheduleSync();
  await clearActiveSession();
  view = "today";
  render();
}

async function removeHistoryWorkout(id: string): Promise<void> {
  if (!confirm("Delete this workout? It will be removed from history.")) return;
  const wasActive = settings.activeWorkoutId === id || activeWorkout?.id === id;
  await deleteWorkout(id);
  scheduleSync();
  if (wasActive) {
    await clearActiveSession();
  } else {
    workouts = await listWorkouts(profileId);
  }
  render();
}

function timeLabel(value: string | number): string {
  return new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

async function fixFinishTime(id: string): Promise<void> {
  const workout = workouts.find((item) => item.id === id);
  const suggested = workout ? suggestedFinishAt(workout) : null;
  if (!workout?.finishedAt || !suggested) return;
  const ok = confirm(
    `Change the end time from ${timeLabel(workout.finishedAt)} to ${timeLabel(suggested)}, two minutes after the last set? Sets are not changed.`,
  );
  if (!ok) return;
  workout.finishedAt = suggested;
  await saveWorkout(workout);
  scheduleSync();
  render();
}

function lastFinishedDayId(): string | null {
  const finished = workouts.find((workout) => workout.finishedAt);
  return finished?.dayId ?? null;
}

function isCardioId(exerciseId: string): boolean {
  return Boolean(findExercise(profileId, exerciseId)?.cardio);
}

function setChips(sets: LoggedSet[]): string {
  return [...sets]
    .sort((a, b) => a.setIndex - b.setIndex)
    .map((set) =>
      isCardioId(set.exerciseId)
        ? `<span class="set-chip">${set.reps} min</span>`
        : `<span class="set-chip">${set.weight}<span class="times">×</span>${set.reps}</span>`,
    )
    .join("");
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

// One row per exercise, in program order, with its sets as chips that wrap whole.
function setLines(workout: Workout): string {
  const order = new Map<string, number>();
  days()
    .flatMap((day) => day.exercises)
    .forEach((exercise, index) => {
      for (const id of [exercise.id, ...(exercise.alternatives ?? []).map((item) => item.id)]) {
        if (!order.has(id)) order.set(id, index);
      }
    });
  const groups = new Map<string, LoggedSet[]>();
  for (const set of workout.sets) {
    groups.set(set.exerciseId, [...(groups.get(set.exerciseId) ?? []), set]);
  }
  return [...groups]
    .sort(([a], [b]) => (order.get(a) ?? 999) - (order.get(b) ?? 999))
    .map(([exerciseId, sets]) => {
      const note = workout.notes?.[exerciseId]?.trim();
      return `
      <div class="set-group">
        <div class="set-group-name">${exerciseName(profileId, exerciseId)}</div>
        <div class="set-chips">${setChips(sets)}</div>
        ${note ? `<div class="muted set-note">${escapeHtml(note)}</div>` : ""}
      </div>`;
    })
    .join("");
}

function openCalendarDate(dateKey: string): void {
  selectedCalendarDate = dateKey;
  const parsed = parseDateKey(dateKey);
  calendarYear = parsed.getFullYear();
  calendarMonth = parsed.getMonth();
  view = "calendar";
  render();
}

function renderTimer(): string {
  if (!rest) return "";
  const left = remainingSeconds(rest);
  const clockClass = left < 0 ? "over" : "";
  return `
    <section class="timer-bar">
      <div class="timer-readout">
        <div class="muted">Rest · Target ${formatClock(rest.prescribed)}</div>
        <div class="timer-clock ${clockClass}" data-rest-clock>${formatClock(left)}</div>
      </div>
      <div class="timer-actions">
        <button data-action="rest-minus" aria-label="Subtract 15 seconds">−15s</button>
        <button data-action="rest-plus" aria-label="Add 15 seconds">+15s</button>
        <button data-action="rest-skip">Skip</button>
      </div>
    </section>
  `;
}


// ---------- Plan: deload weeks, rest days, cardio, steps ----------

function plan(): Program["schedule"] {
  return currentProgram().schedule;
}

function shortMonthDay(dateKey: string): string {
  return parseDateKey(dateKey).toLocaleDateString([], { month: "short", day: "numeric" });
}

function planTitle(info: PlanWeekInfo): string {
  if (info.weekNumber === 0) return "Deload Week · Before Block A";
  if (info.phase === "deload") return `Week ${info.weekNumber} of ${info.totalWeeks} · Deload`;
  return `Week ${info.weekNumber} of ${info.totalWeeks} · Block ${info.block ?? ""}`;
}

function nextDeload(info: PlanWeekInfo, dateKey: string): PlanWeekInfo | undefined {
  const later = [...planOverview(plan(), dateKey), ...planOverview(plan(), addDays(info.weekStart, 7 * 13))];
  return later.find((week) => week.phase === "deload" && week.weekStart > info.weekStart);
}

function planSubtitle(info: PlanWeekInfo, dateKey: string): string {
  if (info.phase === "deload") {
    const after = planWeek(plan(), addDays(info.weekEnd, 1));
    const back = after?.block ? `Block ${after.block} starts ${shortMonthDay(after.weekStart)}` : "";
    return ["Same sets at 50–60% weight", back].filter(Boolean).join(" · ");
  }
  const deload = nextDeload(info, dateKey);
  return deload ? `Next deload week starts ${shortMonthDay(deload.weekStart)}` : "";
}

function stretchRoutine(): string[] {
  return plan()?.rest?.routine ?? [];
}

function stretchState(dateKey: string): "done" | "partial" | "none" {
  const ticks = stretchDone[dateKey]?.length ?? 0;
  const total = stretchRoutine().length;
  if (!ticks) return "none";
  return total && ticks >= total ? "done" : "partial";
}

function stepGoal(): number {
  return plan()?.stepGoal ?? DEFAULT_STEP_GOAL;
}

function formatSteps(count: number): string {
  return count.toLocaleString("en-US");
}

function workoutsOn(dateKey: string): Workout[] {
  return workouts.filter((workout) => workout.finishedAt && workout.date === dateKey);
}

function cardioOn(dateKey: string): number {
  return workoutsOn(dateKey).reduce((sum, workout) => sum + cardioMinutes(workout, isCardioId), 0);
}

function plannedLabel(dateKey: string): string {
  const planned = plannedFor(currentProgram(), dateKey);
  if (!planned) return "";
  if (planned.kind === "rest") return "Rest day · 15-min stretch + walk";
  return `${planned.day.name}${planned.cardio ? " + Zone 2 cardio" : ""}`;
}

function renderStepsLine(dateKey: string): string {
  const count = steps[dateKey];
  const goal = stepGoal();
  const level = stepLevel(count, plan());
  const percent = count == null ? 0 : Math.min(100, Math.round((count / goal) * 100));
  const text =
    count == null
      ? Object.keys(steps).length
        ? "No step reading yet today"
        : stepsError
          ? `Steps: ${stepsError}`
          : syncConfig
            ? "No steps received yet. Run the Log Steps Shortcut, then Data → Fetch Steps Now"
            : "Steps: connect the Sheet and the iPhone Shortcut in Data"
      : count >= goal
        ? `${formatSteps(count)} steps · Goal hit`
        : `${formatSteps(count)} / ${formatSteps(goal)} steps · ${formatSteps(goal - count)} to go`;
  return `
    <div class="steps-line ${level}">
      <div class="steps-track"><span style="width:${percent}%"></span></div>
      <span class="muted">${text}</span>
    </div>`;
}

function renderStretchList(dateKey: string): string {
  const routine = stretchRoutine();
  if (!routine.length) return "";
  const ticked = new Set(stretchDone[dateKey] ?? []);
  return `
    <div class="stretch-list">
      ${routine
        .map(
          (item, index) => `
        <button class="stretch-item ${ticked.has(index) ? "ticked" : ""}" data-stretch-date="${dateKey}" data-stretch-index="${index}" aria-pressed="${ticked.has(index)}">
          <span class="stretch-box" aria-hidden="true">${ticked.has(index) ? "✓" : ""}</span>
          <span>${escapeHtml(item)}</span>
        </button>`,
        )
        .join("")}
    </div>`;
}

async function toggleStretch(dateKey: string, index: number): Promise<void> {
  const ticked = new Set(stretchDone[dateKey] ?? []);
  if (ticked.has(index)) ticked.delete(index);
  else ticked.add(index);
  stretchDone = { ...stretchDone, [dateKey]: [...ticked].sort((a, b) => a - b) };
  if (!ticked.size) delete stretchDone[dateKey];
  await saveStretchState(profileId, stretchDone);
  render();
}

function renderMissed(today: string): string {
  const missed = missedSessions(currentProgram(), today, workouts);
  if (!missed.length) return "";
  return `
    <div class="today-plan missed-list">
      <span class="label">Missed This Week</span>
      ${missed
        .map(
          ({ date, day }) => `
        <div class="missed-row">
          <span><strong>${day.name}</strong> <span class="muted">${shortWeekday(date)}</span></span>
          <button class="small" data-start="${day.id}" aria-label="Start missed ${day.name}">Start</button>
        </div>`,
        )
        .join("")}
    </div>`;
}

function renderPlanList(today: string): string {
  return `
    <div class="plan-list">
      ${planOverview(plan(), today)
        .map((week) => {
          const current = today >= week.weekStart && today <= week.weekEnd;
          const label = week.phase === "deload" ? "Deload" : `Block ${week.block ?? ""}`;
          return `
          <div class="plan-row ${week.phase} ${current ? "current" : ""}">
            <span class="plan-week">${week.weekNumber === 0 ? "0" : week.weekNumber}</span>
            <span>${shortMonthDay(week.weekStart)} – ${shortMonthDay(week.weekEnd)}</span>
            <span class="plan-phase">${label}</span>
          </div>`;
        })
        .join("")}
    </div>`;
}

// The plan card at the top of Today and Calendar.
function renderPlanCard(dateKey: string, withToday: boolean): string {
  const info = planWeek(plan(), dateKey);
  const today = todayDate();
  if (!plan()) {
    // Profiles without a dated plan still get today's steps.
    return withToday
      ? `<section class="card plan-card">
          <div class="label">Steps Today</div>
          ${renderStepsLine(today)}
        </section>`
      : "";
  }
  if (!info) {
    const start = planOverview(plan(), plan()!.start)[0];
    return `
      <section class="card plan-card">
        <div class="label">Plan</div>
        <h2>Starts ${shortMonthDay(start.weekStart)}</h2>
        ${withToday ? renderStepsLine(today) : ""}
      </section>`;
  }
  const planned = plannedFor(currentProgram(), today);
  const isRest = planned?.kind === "rest";
  const doneToday = planned?.kind === "lift" && workoutsOn(today).some((workout) => workout.dayId === planned.day.id);
  return `
    <section class="card plan-card ${info.phase}">
      <button class="plan-head" data-action="plan-toggle" aria-expanded="${planOpen}">
        <span>
          <span class="label">Plan</span>
          <h2>${planTitle(info)}</h2>
          <span class="muted">${planSubtitle(info, dateKey)}</span>
        </span>
        <span class="chevron ${planOpen ? "open" : ""}" aria-hidden="true">›</span>
      </button>
      ${planOpen ? renderPlanList(today) : ""}
      ${
        withToday
          ? `<div class="today-plan">
              <span class="label">Today</span>
              <strong>${plannedLabel(today) || "Open day"}${doneToday ? " · Done" : ""}</strong>
            </div>
            ${renderMissed(today)}
            ${renderStepsLine(today)}
            ${isRest ? renderStretchList(today) : ""}`
          : ""
      }
    </section>`;
}

// Totals for the plan week (Tue–Mon) holding `dateKey`, counting only days up to today.
function weekSummary(dateKey: string): string {
  const schedule = plan();
  // Plan weeks run from the plan's start weekday (Tuesday), also before and after the plan.
  // Without a plan, weeks run Sunday to Saturday like the calendar grid.
  const startDay = schedule ? parseDateKey(schedule.start).getDay() : 0;
  const offset = (parseDateKey(dateKey).getDay() - startDay + 7) % 7;
  const info = { weekStart: addDays(dateKey, -offset) };
  const today = todayDate();
  let lifts = 0;
  let liftsPlanned = 0;
  let cardio = 0;
  let cardioPlanned = 0;
  let stepDays = 0;
  let stepTracked = 0;
  let stretch = 0;
  let restDays = 0;
  for (let i = 0; i < 7; i += 1) {
    const key = addDays(info.weekStart, i);
    const planned = plannedFor(currentProgram(), key);
    if (planned?.kind === "lift") {
      liftsPlanned += 1;
      if (planned.cardio) cardioPlanned += 1;
    }
    if (planned?.kind === "rest") restDays += 1;
    if (key > today) continue;
    if (workoutsOn(key).some((workout) => workout.sets.some((set) => !isCardioId(set.exerciseId)))) lifts += 1;
    if (cardioOn(key) > 0) cardio += 1;
    if (steps[key] != null) {
      stepTracked += 1;
      if (steps[key] >= stepGoal()) stepDays += 1;
    }
    if (planned?.kind === "rest" && stretchState(key) === "done") stretch += 1;
  }
  const parts = [
    liftsPlanned ? `${lifts}/${liftsPlanned} lifts` : "",
    cardioPlanned ? `${cardio}/${cardioPlanned} cardio` : "",
    stepTracked ? `${stepDays}/${stepTracked} days ≥${Math.round(stepGoal() / 1000)}k steps` : "",
    restDays ? `${stretch}/${restDays} stretch` : "",
  ].filter(Boolean);
  return parts.length ? `<div class="week-summary">${parts.join(" · ")}</div>` : "";
}

// Why the last step pull failed, shown on Train and Data so a stale script is easy to spot.
let stepsError = "";

async function refreshSteps(force = false): Promise<void> {
  if (!syncConfig) return;
  if (!force && Date.now() - stepsPulledAt < 5 * 60_000) return;
  stepsPulledAt = Date.now();
  try {
    const pulled = await pullSteps(profileId, addDays(todayDate(), -120));
    if (!pulled) return;
    steps = pulled;
    stepsError = "";
  } catch (error) {
    // Keep the cached numbers, but say why nothing new arrived.
    stepsError = error instanceof Error ? error.message : "Could not fetch steps from the Sheet.";
  }
  if (view === "today" || view === "calendar") render();
}

function renderToday(): string {
  const today = todayDate();
  // Programs without weekdays (Wendy's) have no calendar to follow, so they keep the rotation.
  const next = nextPlanned(currentProgram(), today, workouts);
  const suggested = next?.day.id ?? suggestedDayId(days(), lastFinishedDayId());
  const nextLabel = next ? `Next · ${next.date === today ? "Today" : shortWeekday(next.date)}` : "Next";
  const activeDay = activeWorkout ? dayById(activeWorkout.dayId) : null;
  const week = weekDates();
  const weekStart = formatDateKey(week[0]);
  const weekEnd = formatDateKey(week[6]);
  const trained = uniqueFinishedDates(workouts, weekStart, weekEnd);
  const trainedSet = new Set(trained);
  const dayWord = trained.length === 1 ? "Day" : "Days";
  return `
    ${renderPlanCard(today, true)}
    <section class="card">
      <div class="week-head">
        <div>
          <div class="label">This Week</div>
          <h2>${formatWeekRange(week)}</h2>
          <div class="muted">${trained.length} ${dayWord} Trained</div>
        </div>
      </div>
      <div class="week-strip">
        ${week
          .map((date, index) => {
            const key = formatDateKey(date);
            const classes = [
              "week-day",
              key === today ? "today" : "",
              trainedSet.has(key) ? "hit" : "",
              planWeek(plan(), key)?.phase === "deload" && plannedFor(currentProgram(), key)?.kind !== "rest" ? "deload" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return `
              <button class="${classes}" data-cal-date="${key}">
                <span class="week-dow">${WEEKDAY_LETTERS[index]}</span>
                <span class="week-num">${date.getDate()}</span>
              </button>`;
          })
          .join("")}
      </div>
      ${renderStreak()}
    </section>
    ${
      activeDay
        ? `<section class="card">
            <div class="label">In Progress</div>
            <h2>${activeDay.name}</h2>
            <button class="primary" data-action="resume">Resume Workout</button>
          </section>`
        : ""
    }
    <section class="card">
      <div class="label">Start a Day</div>
      <div class="day-grid">
        ${days()
          .map(
            (day) => `
          <button class="chip ${day.id === suggested ? "suggested" : ""}" data-start="${day.id}">
            <span class="chip-text">
              ${day.name}
              <small>${day.focus}</small>
            </span>
            ${day.id === suggested ? `<span class="pill">${nextLabel}</span>` : ""}
          </button>`,
          )
          .join("")}
      </div>
    </section>
    ${renderMilestones()}
  `;
}

function currentStreak(): Streak {
  return dayStreak(workouts, days().length, todayDate());
}

function shortWeekday(dateKey: string): string {
  return parseDateKey(dateKey).toLocaleDateString([], { weekday: "short" });
}

function weekdayLabel(dateKey: string): string {
  return parseDateKey(dateKey).toLocaleDateString([], { weekday: "long" });
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function renderStreak(): string {
  const streak = currentStreak();
  if (!streak.days) {
    return `
      <div class="streak off">
        <span class="streak-count">0</span>
        <span class="streak-text">
          <strong>No Streak Yet</strong>
          <small class="muted">Train today to start one${streak.best ? ` · Best: ${plural(streak.best, "day")}` : ""}</small>
        </span>
      </div>`;
  }
  const keep =
    streak.trainBy === todayDate()
      ? "Train today to keep it going"
      : `Train by ${weekdayLabel(streak.trainBy ?? todayDate())} to keep it going`;
  return `
    <div class="streak">
      <span class="streak-count">${streak.days}</span>
      <span class="streak-text">
        <strong>Day Streak</strong>
        <small class="muted">${plural(streak.workouts, "workout")} · ${plural(streak.restDays, "rest day")}</small>
        <small class="muted">${keep}</small>
      </span>
    </div>`;
}

function renderMilestones(): string {
  if (!milestones.length) return "";
  const done = milestones.filter((item) => item.done).length;
  return `
    <section class="card">
      <div class="card-head">
        <div class="label">Goals</div>
        <div class="muted">${done} of ${milestones.length} Hit</div>
      </div>
      <div class="milestones">
        ${milestones
          .map(
            (item) => `
          <button class="milestone ${item.done ? "done-goal" : ""}" data-milestone="${item.id}" aria-pressed="${item.done}">
            <span class="milestone-check">${item.done ? "✓" : ""}</span>
            <span>
              <span class="milestone-target">${item.target}</span>
              <small class="muted">${item.lift}</small>
            </span>
          </button>`,
          )
          .join("")}
      </div>
    </section>
  `;
}

async function toggleMilestone(id: string): Promise<void> {
  milestones = milestones.map((item) => (item.id === id ? { ...item, done: !item.done } : item));
  const state = Object.fromEntries(milestones.map((item) => [item.id, item.done]));
  await saveMilestoneState(profileId, state);
  scheduleSync();
  render();
}

function loggedCount(exercise: Exercise): number {
  return activeWorkout?.sets.filter((set) => set.exerciseId === exercise.id).length ?? 0;
}

function isCollapsed(exercise: Exercise): boolean {
  return collapsedOverride[exercise.id] ?? loggedCount(exercise) >= setCount(exercise);
}

function renderSetRow(exercise: Exercise, setIndex: number): string {
  const key = draftKey(exercise.id, setIndex);
  const draft = drafts[key] ?? { weight: 0, reps: exercise.repMin };
  const logged = activeWorkout?.sets.find(
    (set) => set.exerciseId === exercise.id && set.setIndex === setIndex,
  );
  if (exercise.cardio) {
    return `
    <div class="set-row cardio-row" data-exercise="${exercise.id}" data-set="${setIndex}">
      <div class="set-row-head">
        <div class="set-label">Session</div>
        <button class="done ${logged ? "complete" : ""}" data-complete="${exercise.id}" data-set="${setIndex}">
          ${logged ? "Logged" : "Done"}
        </button>
      </div>
      <div class="stepper-field">
        <span class="muted">Minutes</span>
        <div class="stepper">
          <button data-step="reps" data-delta="-5" aria-label="Fewer minutes">−</button>
          <input inputmode="numeric" data-field="reps" value="${draft.reps}" aria-label="Minutes" />
          <button data-step="reps" data-delta="5" aria-label="More minutes">+</button>
        </div>
      </div>
    </div>
  `;
  }
  return `
    <div class="set-row" data-exercise="${exercise.id}" data-set="${setIndex}">
      <div class="set-row-head">
        <div class="set-label">Set ${setIndex + 1}</div>
        <button class="done ${logged ? "complete" : ""}" data-complete="${exercise.id}" data-set="${setIndex}">
          ${logged ? "Logged" : "Done"}
        </button>
      </div>
      <div class="stepper-field">
        <span class="muted">Weight</span>
        <div class="stepper">
          <button data-step="weight" data-delta="${-exercise.incrementLb || -2.5}" aria-label="Less weight">−</button>
          <input inputmode="${exercise.assisted ? "text" : "decimal"}" data-field="weight" value="${draft.weight}" aria-label="Weight in pounds" />
          <button data-step="weight" data-delta="${exercise.incrementLb || 2.5}" aria-label="More weight">+</button>
        </div>
      </div>
      <div class="stepper-field">
        <span class="muted">Reps</span>
        <div class="stepper">
          <button data-step="reps" data-delta="-1" aria-label="Fewer reps">−</button>
          <input inputmode="numeric" data-field="reps" value="${draft.reps}" aria-label="Reps" />
          <button data-step="reps" data-delta="1" aria-label="More reps">+</button>
        </div>
      </div>
    </div>
  `;
}

// Only shown for exercises the program gives alternatives, so other programs look unchanged.
function renderSwap(slot: Exercise, exercise: Exercise, logged: number): string {
  if (!slot.alternatives?.length) return "";
  const options = [slot, ...slot.alternatives]
    .map((item) => `<option value="${item.id}" ${item.id === exercise.id ? "selected" : ""}>${item.name}</option>`)
    .join("");
  return `
    <label class="swap ${logged ? "locked" : ""}">
      <span class="muted">${logged ? "Swap locked after a logged set" : "Swap"}</span>
      <select data-swap="${slot.id}" ${logged ? "disabled" : ""} aria-label="Swap ${slot.name}">${options}</select>
    </label>`;
}

function renderNote(exercise: Exercise): string {
  if (!currentProgram().exerciseNotes || !activeWorkout) return "";
  const note = activeWorkout.notes?.[exercise.id] ?? "";
  const previous = lastNote(workouts, exercise.id);
  const hint = previous ? `<div class="muted note-hint">Last note: ${escapeHtml(previous)}</div>` : "";
  if (!openNotes.has(exercise.id)) {
    return `
      ${hint}
      <button class="note-toggle ${note.trim() ? "has-note" : ""}" data-note-toggle="${exercise.id}">
        ${note.trim() ? escapeHtml(note.trim()) : "+ Note"}
      </button>`;
  }
  return `
    ${hint}
    <div class="note-edit">
      <textarea rows="1" data-note="${exercise.id}" placeholder="Seat height, machine swap, how it felt…">${escapeHtml(note)}</textarea>
      <button class="small" data-note-toggle="${exercise.id}">Done</button>
    </div>`;
}

function renderWorkout(): string {
  if (!activeWorkout) return `<section class="card">No active workout.</section>`;
  const day = dayById(activeWorkout.dayId);
  if (!day) return `<section class="card">Unknown day.</section>`;
  return `
    <div class="workout-sticky">
      <section class="session-bar">
        <div class="muted">Session</div>
        <div class="session-clock" data-session-clock>${formatClock(sessionElapsed())}</div>
      </section>
      ${renderTimer()}
    </div>
    <section class="card">
      <div class="row">
        <div>
          <div class="muted">${day.focus}</div>
          <h2>${day.name}</h2>
        </div>
        <div class="row-actions">
          <button class="danger" data-action="cancel">Cancel</button>
          <button data-action="finish">Finish</button>
        </div>
      </div>
      ${day.notes ? `<p class="muted day-notes">${day.notes}</p>` : ""}
      ${
        activeWorkout.deload
          ? `<div class="deload-banner">
              <strong>Deload week</strong>
              <span>Same sets and reps at about 55% of your working weights (50–60%). Every set should feel easy: stop 4+ reps short of failure. Next week's weights come from your last full week.</span>
              <button class="small" data-action="deload-toggle">Use Normal Weights</button>
            </div>`
          : `<button class="small ghost-link" data-action="deload-toggle">Joints beat up? Switch to deload weights</button>`
      }
    </section>
    ${day.exercises
      .map((slot) => {
        const exercise = swappedExercise(slot, activeWorkout?.swaps);
        const last = lastWorkingSets(workouts, exercise.id);
        const next = sessionTarget(exercise);
        const side = exercise.laterality === "per_side" ? " each side" : "";
        const count = loggedCount(exercise);
        const sets = setCount(exercise);
        const lastLogged = activeWorkout?.sets.some((set) => set.exerciseId === exercise.id && set.setIndex === sets - 1);
        const collapsed = isCollapsed(exercise);
        const today = activeWorkout?.sets
          .filter((set) => set.exerciseId === exercise.id)
          .sort((a, b) => a.setIndex - b.setIndex);
        return `
          <section class="card exercise ${collapsed ? "collapsed" : ""} ${count >= sets ? "all-logged" : ""}">
            <button class="exercise-head" data-toggle-exercise="${exercise.id}" aria-expanded="${!collapsed}">
              <span class="exercise-title">
                <h3>${exercise.name}</h3>
                <span class="muted">${count} of ${sets} sets logged</span>
              </span>
              <span class="chevron" aria-hidden="true">›</span>
            </button>
            ${
              collapsed
                ? today?.length
                  ? `<div class="set-chips">${setChips(today)}</div>`
                  : ""
                : `
            ${
              exercise.cardio
                ? `<div class="muted">${exercise.repMin}–${exercise.repMax} min · After lifting</div>`
                : `<div class="muted">${sets} × ${exercise.repMin}–${exercise.repMax}${side} · Rest ${formatClock(exercise.restSeconds)}</div>
            <div class="muted">Last: ${formatLastSession(last)}</div>
            <div>${activeWorkout?.deload ? "Deload" : "Next"}: ${next == null ? "Choose a starting weight" : `${next} lb`}</div>`
            }
            ${exercise.notes ? `<div class="muted">${exercise.notes}</div>` : ""}
            ${renderSwap(slot, exercise, count)}
            ${renderNote(exercise)}
            ${Array.from({ length: sets }, (_, i) => renderSetRow(exercise, i)).join("")}
            <div class="set-count">
              <span class="muted">${sets === exercise.sets ? `Program: ${exercise.sets}` : `Program: ${exercise.sets} · Today: ${sets}`}</span>
              <button class="small" data-set-count="${exercise.id}" data-count-delta="-1" ${sets <= 1 || lastLogged ? "disabled" : ""}>− Set</button>
              <button class="small" data-set-count="${exercise.id}" data-count-delta="1">+ Set</button>
            </div>`
            }
          </section>
        `;
      })
      .join("")}
  `;
}

function dayDate(dateKey: string): string {
  return parseDateKey(dateKey).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function historyMeta(workout: Workout): string {
  if (!workout.finishedAt) return `${dayDate(workout.date)} · In Progress`;
  const duration = formatDuration(elapsedSeconds(Date.parse(workout.startedAt), Date.parse(workout.finishedAt)));
  return `${dayDate(workout.date)} · ${duration}`;
}

function renderHistory(): string {
  if (!workouts.length) {
    return `<section class="card">No workouts yet. Log a session and it will show up here.</section>`;
  }
  return workouts
    .map((workout) => {
      const day = dayLabel(profileId, workout.dayId);
      const lines = setLines(workout);
      return `
        <section class="card">
          <div class="row">
            <div>
              <div class="muted">${historyMeta(workout)}</div>
              <h3>${day.name}</h3>
            </div>
            <button class="danger small" data-delete-workout="${workout.id}">Delete</button>
          </div>
          ${
            isLateFinish(workout)
              ? `<div class="late-finish">
                  <span class="muted">Ended long after the last set.</span>
                  <button data-fix-finish="${workout.id}">Fix End Time</button>
                </div>`
              : ""
          }
          ${lines || `<div class="muted">No sets logged.</div>`}
        </section>
      `;
    })
    .join("");
}

function renderCalendarCell(date: Date | null, byDate: Map<string, Workout[]>, today: string): string {
  if (!date) return `<div class="month-cell empty"></div>`;
  const key = formatDateKey(date);
  const hit = byDate.has(key);
  const planned = plannedFor(currentProgram(), key);
  const week = planWeek(plan(), key);
  const blockStart = week?.blockStart === key ? week.block : undefined;
  const isPast = key < today;
  // Only days inside the plan can be missed; earlier weeks followed the old rotation.
  const missed = planned?.kind === "lift" && isPast && !hit && week != null;
  const restDay = planned?.kind === "rest";
  const stretch = restDay ? stretchState(key) : "none";
  const cardioDone = cardioOn(key) > 0;
  const level = stepLevel(steps[key], plan());
  const classes = [
    "month-cell",
    hit ? "hit" : "",
    missed ? "missed" : "",
    restDay ? "rest" : "",
    stretch === "done" ? "stretched" : "",
    week?.phase === "deload" && !restDay ? "deload" : "",
    key === selectedCalendarDate ? "selected" : "",
    key === today ? "today" : "",
    key > today ? "future" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const tag = planned?.kind === "lift" ? (planned.day.short ?? planned.day.name.slice(0, 2)) : restDay ? "Rest" : "";
  const label = [
    dayDate(key),
    plannedLabel(key),
    hit ? "trained" : missed ? "missed" : "",
    steps[key] != null ? `${formatSteps(steps[key])} steps` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return `
    <button class="${classes}" data-month-date="${key}" aria-label="${label}">
      ${blockStart ? `<span class="block-tag">${blockStart}</span>` : ""}
      <span class="cell-num">${date.getDate()}</span>
      <span class="cell-plan">${tag}</span>
      <span class="cell-marks">
        ${
          planned?.kind === "lift" && planned.cardio
            ? `<i class="cardio-dot ${cardioDone ? "on" : ""}" title="Cardio"></i>`
            : cardioDone
              ? `<i class="cardio-dot on" title="Cardio"></i>`
              : ""
        }
      </span>
      <span class="steps-bar ${level}"></span>
    </button>`;
}

function renderCalendarDetail(byDate: Map<string, Workout[]>, today: string): string {
  const key = selectedCalendarDate;
  const selected = byDate.get(key) ?? [];
  const planned = plannedFor(currentProgram(), key);
  const info = planWeek(plan(), key);
  const minutes = cardioOn(key);
  const count = steps[key];
  const facts = [
    info ? planTitle(info) : "",
    planned ? `Planned: ${plannedLabel(key)}` : "",
    minutes ? `Cardio: ${minutes} min` : planned?.kind === "lift" && planned.cardio && key <= today ? "Cardio: not logged" : "",
    count != null ? `Steps: ${formatSteps(count)}${count >= stepGoal() ? " · goal hit" : ""}` : "",
  ].filter(Boolean);
  return `
    <section class="card">
      <h3>${dayDate(key)}</h3>
      ${facts.map((fact) => `<div class="muted">${fact}</div>`).join("")}
      ${
        selected.length
          ? selected
              .map((workout) => {
                const day = dayLabel(profileId, workout.dayId);
                const lines = setLines(workout);
                return `
                  <div class="cal-detail">
                    <div class="muted">${historyMeta(workout)}${workout.deload ? " · Deload" : ""}</div>
                    <h3>${day.name}</h3>
                    ${day.focus ? `<div class="muted">${day.focus}</div>` : ""}
                    ${lines || `<div class="muted">No sets logged.</div>`}
                  </div>`;
              })
              .join("")
          : planned?.kind === "rest"
            ? ""
            : `<div class="muted cal-empty">No workout logged</div>`
      }
      ${planned?.kind === "rest" && key <= today ? `<div class="label stretch-label">Stretch</div>${renderStretchList(key)}` : ""}
    </section>`;
}

function renderCalendar(): string {
  const today = todayDate();
  const week = weekDates();
  const weekCount = uniqueFinishedDates(workouts, formatDateKey(week[0]), formatDateKey(week[6])).length;
  const monthStart = formatDateKey(new Date(calendarYear, calendarMonth, 1));
  const monthEnd = formatDateKey(new Date(calendarYear, calendarMonth + 1, 0));
  const monthCount = uniqueFinishedDates(workouts, monthStart, monthEnd).length;
  const byDate = finishedWorkoutsByDate(workouts);
  const weekWord = weekCount === 1 ? "Day" : "Days";
  const monthWord = monthCount === 1 ? "Day" : "Days";
  return `
    ${renderPlanCard(selectedCalendarDate, false)}
    <section class="card">
      <div class="month-nav">
        <button data-cal-shift="-1" aria-label="Previous month">‹</button>
        <h2>${formatMonthTitle(calendarYear, calendarMonth)}</h2>
        <button data-cal-shift="1" aria-label="Next month">›</button>
      </div>
      <div class="muted cal-stats">${weekCount} ${weekWord} This Week · ${monthCount} ${monthWord} This Month</div>
      <div class="month-grid">
        ${WEEKDAY_LETTERS.map((letter) => `<div class="month-dow">${letter}</div>`).join("")}
        ${monthCells(calendarYear, calendarMonth)
          .map((date) => renderCalendarCell(date, byDate, today))
          .join("")}
      </div>
      <div class="cal-legend">
        ${plan() ? `<span><i class="legend-swatch deload"></i>Deload week</span><span><i class="cardio-dot on"></i>Cardio</span>` : ""}
        <span><i class="steps-bar goal"></i>${Math.round(stepGoal() / 1000)}k steps</span>
        <span><i class="steps-bar partial"></i>7k+</span>
      </div>
      ${weekSummary(selectedCalendarDate)}
    </section>
    ${renderCalendarDetail(byDate, today)}
  `;
}

const PROGRESS_RANGES: Array<{ weeks: number; label: string }> = [
  { weeks: 12, label: "3 Months" },
  { weeks: 26, label: "6 Months" },
  { weeks: 0, label: "All Time" },
];

function shortDate(dateKey: string): string {
  return parseDateKey(dateKey).toLocaleDateString([], { month: "short", day: "numeric" });
}

function rangeWeeks(today: string): number {
  if (progressRange) return progressRange;
  const first = workouts.filter((workout) => workout.finishedAt).map((workout) => workout.date).sort()[0];
  if (!first) return 12;
  const span = Math.round((parseDateKey(weekStartKey(today)).getTime() - parseDateKey(weekStartKey(first)).getTime()) / (7 * 86_400_000));
  return Math.min(104, Math.max(4, span + 1));
}

function statTile(label: string, value: string, unit = "", note = ""): string {
  return `
    <div class="stat-tile">
      <div class="label">${label}</div>
      <div class="stat-value">${value}${unit ? `<span class="stat-unit">${unit}</span>` : ""}</div>
      ${note ? `<small class="muted">${note}</small>` : ""}
    </div>`;
}

function renderProgress(): string {
  if (!workouts.some((workout) => workout.finishedAt)) {
    return `<section class="card">Finish a workout and your trends will show up here.</section>`;
  }
  const today = todayDate();
  const weeks = rangeWeeks(today);
  const buckets = weeklyBuckets(workouts, weeks, today);
  const since = buckets[0].start;
  const streak = currentStreak();
  const planned = days().length;
  const inRange = workoutsSince(workouts, since);
  const perWeek = inRange / weeks;

  const summaries = exerciseSummaries(workouts);
  if (!progressExercise || !summaries.some((item) => item.exerciseId === progressExercise)) {
    progressExercise = summaries[0]?.exerciseId ?? null;
  }
  const nameOf = (id: string) => exerciseName(profileId, id);
  const series = progressExercise ? liftSeries(workouts, progressExercise).filter((point) => point.date >= since) : [];
  const metricValue = (point: LiftPoint) => (progressMetric === "e1rm" ? point.e1rm : point.topWeight);
  const change = series.length > 1 ? metricValue(series[series.length - 1]) - metricValue(series[0]) : 0;
  const changeLabel =
    series.length > 1
      ? `${change >= 0 ? "+" : "−"}${Math.round(Math.abs(change))} lb since ${shortDate(series[0].date)}`
      : series.length === 1
        ? "One session so far. The line starts with your next one."
        : "No sessions in this range.";

  const frequency = columnChart(
    buckets.map((bucket) => ({
      label: shortDate(bucket.start),
      value: bucket.days,
      tip: `${bucket.days} of ${planned} days · Week of ${shortDate(bucket.start)}`,
    })),
    "Days trained per week",
    planned,
  );
  const volume = columnChart(
    buckets.map((bucket) => ({
      label: shortDate(bucket.start),
      value: bucket.volume,
      tip: `${bucket.volume.toLocaleString()} lb · Week of ${shortDate(bucket.start)}`,
    })),
    "Weekly volume in pounds",
  );
  const lift = lineChart(
    series.map((point) => ({
      x: parseDateKey(point.date).getTime(),
      y: Math.round(metricValue(point)),
      tip:
        progressMetric === "e1rm"
          ? `${Math.round(point.e1rm)} lb Est. 1RM · ${point.e1rmSet} · ${shortDate(point.date)}`
          : `${point.topSet} lb Top Set · ${shortDate(point.date)}`,
    })),
    `${progressExercise ? nameOf(progressExercise) : "Lift"} trend`,
    (x) => new Date(x).toLocaleDateString([], { month: "short", day: "numeric" }),
  );

  return `
    <div class="toggle range-toggle">
      ${PROGRESS_RANGES.map(
        (item) =>
          `<button data-range="${item.weeks}" class="${item.weeks === progressRange ? "active" : ""}">${item.label}</button>`,
      ).join("")}
    </div>
    <div class="stat-grid">
      ${statTile("Current Streak", `${streak.days}`, streak.days === 1 ? "day" : "days", streak.days ? `Includes ${plural(streak.restDays, "rest day")}` : "Train to start one")}
      ${statTile("Best Streak", `${streak.best}`, streak.best === 1 ? "day" : "days", "Longest run")}
      ${statTile("Workouts", `${inRange}`, "", `Since ${shortDate(since)}`)}
      ${statTile("Per Week", perWeek.toFixed(1), "", `Plan: ${planned} days`)}
    </div>
    <section class="card">
      <h3>Lift Progress</h3>
      ${
        summaries.length
          ? `<select id="progress-exercise" class="select" aria-label="Exercise">
              ${summaries
                .map(
                  (item) =>
                    `<option value="${item.exerciseId}" ${item.exerciseId === progressExercise ? "selected" : ""}>${nameOf(item.exerciseId)} (${item.sessions})</option>`,
                )
                .join("")}
            </select>
            <div class="toggle metric-toggle">
              <button data-metric="e1rm" class="${progressMetric === "e1rm" ? "active" : ""}">Est. 1RM</button>
              <button data-metric="top" class="${progressMetric === "top" ? "active" : ""}">Top Weight</button>
            </div>
            <div class="chart-caption">${changeLabel}</div>
            ${lift}`
          : `<div class="muted">Log weighted sets to see lift trends.</div>`
      }
    </section>
    <section class="card">
      <h3>Days Trained per Week</h3>
      <div class="muted chart-caption"><span class="key-line"></span>Line marks your plan of ${planned} days</div>
      ${frequency}
    </section>
    <section class="card">
      <h3>Weekly Volume</h3>
      <div class="muted chart-caption">Weight × reps across all exercises, in lb</div>
      ${volume}
    </section>
    <section class="card">
      <h3>Personal Records</h3>
      ${
        summaries.length
          ? `<table class="pr-table">
              <thead><tr><th>Exercise</th><th>Est. 1RM</th><th>Best Set</th></tr></thead>
              <tbody>
                ${[...summaries]
                  .sort((a, b) => b.best.e1rm - a.best.e1rm)
                  .map(
                    (item) => `
                  <tr>
                    <td>${nameOf(item.exerciseId)}<small class="muted">${shortDate(item.best.date)}</small></td>
                    <td class="num">${Math.round(item.best.e1rm)} lb</td>
                    <td class="num">${item.best.e1rmSet}</td>
                  </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>`
          : `<div class="muted">No records yet.</div>`
      }
    </section>
  `;
}

function showChartTip(target: Element): void {
  const tipText = target.getAttribute("data-tip");
  if (!tipText) return;
  let tip = document.querySelector<HTMLDivElement>("#chart-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "chart-tip";
    tip.setAttribute("role", "status");
    document.body.appendChild(tip);
  }
  root.querySelectorAll(".chart-hit.active").forEach((el) => el.classList.remove("active"));
  target.classList.add("active");
  tip.textContent = tipText;
  tip.hidden = false;
  const box = target.getBoundingClientRect();
  const tipBox = tip.getBoundingClientRect();
  const left = Math.min(Math.max(8, box.left + box.width / 2 - tipBox.width / 2), window.innerWidth - tipBox.width - 8);
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(8, box.top + window.scrollY - tipBox.height - 8)}px`;
}

function hideChartTip(): void {
  const tip = document.querySelector<HTMLDivElement>("#chart-tip");
  if (tip) tip.hidden = true;
  root.querySelectorAll(".chart-hit.active").forEach((el) => el.classList.remove("active"));
}

function syncLabel(state: SyncState): string {
  if (state.status === "off") return "Sync off";
  if (state.status === "syncing") return "Syncing…";
  if (state.status === "error") return `Sync error · ${state.pending} waiting`;
  if (state.pending) return `${state.pending} waiting`;
  return "Synced";
}

function renderSyncBadge(): string {
  const state = syncState();
  return `<span class="sync-badge ${state.status}" data-sync-badge>${syncLabel(state)}</span>`;
}

function renderSync(): string {
  const state = syncState();
  const last = state.lastSyncedAt ? new Date(state.lastSyncedAt).toLocaleString() : "never";
  if (!syncConfig) {
    return `
      <section class="card">
        <h3>Live Sync to Google Sheets</h3>
        <p class="muted">Every set you log is sent to your Google Sheet within seconds. Without signal, sets wait on the phone and go up when you are back online. Setup steps are at the top of <code>apps-script/Code.gs</code>.</p>
        <label class="field">
          <span class="muted">Web App URL</span>
          <input id="sync-url" type="url" placeholder="https://script.google.com/macros/s/…/exec" autocomplete="off" />
        </label>
        <label class="field">
          <span class="muted">Sync Password</span>
          <input id="sync-token" type="password" autocomplete="off" />
        </label>
        <button class="primary" data-action="sync-connect">Connect</button>
        ${syncMessage ? `<p class="sync-message">${syncMessage}</p>` : ""}
      </section>
    `;
  }
  return `
    <section class="card">
      <h3>Live Sync to Google Sheets</h3>
      <div class="sync-status-row">${renderSyncBadge()}</div>
      <p class="muted" data-sync-detail>Last sync: ${last}${state.lastError ? ` · ${state.lastError}` : ""}</p>
      <button class="primary" data-action="sync-now">Sync Now</button>
      <button data-action="sync-restore">Restore from Sheet</button>
      <button data-action="sync-link">Copy Setup Link for Another Phone</button>
      <button data-action="sync-resend">Resend All History</button>
      <button class="danger" data-action="sync-disconnect">Disconnect This Phone</button>
      ${syncMessage ? `<p class="sync-message">${syncMessage}</p>` : ""}
    </section>
  `;
}

// The link the iPhone Shortcut calls. It loads when Data opens, so Copy can run straight from the
// tap: iOS Safari refuses clipboard writes that happen after waiting on the network.
async function loadShortcutUrl(): Promise<void> {
  if (!syncConfig || shortcutUrl || shortcutLoading) return;
  shortcutLoading = true;
  stepsMessage = "";
  const forProfile = profileId;
  try {
    const url = await stepsShortcutUrl(forProfile);
    if (forProfile === profileId) shortcutUrl = url;
  } catch (error) {
    stepsMessage = error instanceof Error ? error.message : "Could not get the Shortcut link.";
  } finally {
    shortcutLoading = false;
  }
  if (view === "backup") render();
}

function renderStepsCard(): string {
  const name = profileById(profileId).name;
  const body = !syncConfig
    ? `<p class="sync-message">Connect this phone to the Google Sheet above first. ${name}'s Shortcut link appears here once it's connected.</p>`
    : shortcutUrl
      ? `<label class="field">
          <span class="muted">${name}'s Shortcut link (tap the box to select it all)</span>
          <textarea class="shortcut-url" readonly rows="4" data-select-all>${escapeHtml(shortcutUrl)}</textarea>
        </label>
        <button class="primary" data-action="steps-copy">Copy Link</button>
        ${typeof navigator !== "undefined" && "share" in navigator ? `<button data-action="steps-share">Share Link…</button>` : ""}
        <p class="muted">This link holds a write-only steps password. It can add step counts but can't read your workouts.</p>`
      : shortcutLoading
        ? `<p class="muted">Getting ${name}'s Shortcut link…</p>`
        : `<button class="primary" data-action="steps-shortcut">Get ${name}'s Shortcut Link</button>`;
  return `
    <section class="card">
      <h3>Steps from Apple Health · ${name}</h3>
      <p class="muted">An iPhone Shortcut sends ${name}'s daily steps from Apple Health to the Sheet at 7 PM (with a reminder if under ${formatSteps(stepGoal())}) and again at 11:55 PM. Build it on ${name}'s own iPhone; setup steps are in the README under "Steps from Apple Health".</p>
      ${body}
      ${stepsMessage ? `<p class="sync-message">${escapeHtml(stepsMessage)}</p>` : ""}
      ${syncConfig ? `<button data-action="steps-refresh">Fetch Steps Now</button>` : ""}
    </section>`;
}

// Copies inside the tap itself; falls back to selecting the text for a manual copy.
async function copyShortcutUrl(): Promise<void> {
  const field = root.querySelector<HTMLTextAreaElement>(".shortcut-url");
  let copied = false;
  try {
    await navigator.clipboard.writeText(shortcutUrl);
    copied = true;
  } catch {
    if (field) {
      field.focus();
      field.setSelectionRange(0, field.value.length);
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
    }
  }
  stepsMessage = copied
    ? "Copied. In Shortcuts, paste it into the Text action, then add Formatted Date, a colon and Rounded Number after it."
    : "Couldn't copy automatically. Tap the box, choose Select All, then Copy.";
  render();
}

function renderBackup(): string {
  return `
    ${renderSync()}
    ${renderStepsCard()}
    <section class="card">
      <h3>Backup File</h3>
      <p class="muted">Saves a JSON file of ${profileById(profileId).name}'s history to this phone, or loads one back. This is separate from the Sheet and does not upload anything. Do not commit that file to the public GitHub repo unless you want the numbers public.</p>
      <button class="primary" data-action="export">Export JSON</button>
      <button data-action="import">Import JSON</button>
      <input class="hidden" id="import-file" type="file" accept="application/json" />
    </section>
    <p class="muted app-version">App version ${__APP_BUILD__}</p>
  `;
}

async function connectFromForm(): Promise<void> {
  const url = root.querySelector<HTMLInputElement>("#sync-url")?.value ?? "";
  const token = root.querySelector<HTMLInputElement>("#sync-token")?.value ?? "";
  syncMessage = "Connecting…";
  render();
  try {
    await afterConnect(await connectSheet({ url, token }), "Connected.");
  } catch (error) {
    syncMessage = error instanceof Error ? error.message : "Could not connect.";
  }
  render();
}

function restoredLabel(result: RestoreResult): string {
  if (!result.added) return "Nothing to restore; this phone already has everything in the Sheet.";
  return `Restored ${result.added} workout${result.added === 1 ? "" : "s"} from the Sheet.`;
}

async function afterConnect(result: RestoreResult | null, lead: string): Promise<void> {
  syncConfig = await getSyncConfig();
  await refresh();
  syncMessage = result?.added
    ? `${lead} ${restoredLabel(result)} Your history on this phone is being sent to the Sheet.`
    : `${lead} Your history on this phone is being sent to the Sheet.`;
  void refreshSteps(true);
  void loadShortcutUrl();
}

async function restoreNow(): Promise<void> {
  if (!confirm("Add any workouts from the Sheet that are missing on this phone? Nothing on this phone is changed or removed.")) {
    return;
  }
  syncMessage = "Restoring…";
  render();
  try {
    const result = await restoreFromSheet();
    await refresh();
    syncMessage = restoredLabel(result);
  } catch (error) {
    syncMessage = error instanceof Error ? error.message : "Could not restore.";
  }
  render();
}

async function connectFromSetupHash(): Promise<void> {
  const config = parseSetupHash(location.hash);
  if (!config) return;
  history.replaceState(null, "", `${location.pathname}${location.search}#${profileId}`);
  if (syncConfig?.url === config.url && syncConfig.token === config.token) return;
  if (!confirm("Connect this phone to the workout Google Sheet?")) return;
  try {
    await afterConnect(await connectSheet(config), "Connected from setup link.");
  } catch (error) {
    syncMessage = error instanceof Error ? error.message : "Could not connect.";
  }
  view = "backup";
  render();
}

function updateSyncIndicators(state: SyncState): void {
  root.querySelectorAll<HTMLElement>("[data-sync-badge]").forEach((el) => {
    el.className = `sync-badge ${state.status}`;
    el.textContent = syncLabel(state);
  });
  const detail = root.querySelector("[data-sync-detail]");
  if (detail) {
    const last = state.lastSyncedAt ? new Date(state.lastSyncedAt).toLocaleString() : "never";
    detail.textContent = `Last sync: ${last}${state.lastError ? ` · ${state.lastError}` : ""}`;
  }
}

function render(): void {
  const titles: Record<View, string> = {
    today: "Train",
    workout: "Workout",
    history: "History",
    calendar: "Calendar",
    progress: "Progress",
    backup: "Sync & Backup",
  };
  hideChartTip();
  renderedDate = todayDate();
  rememberView();
  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-row">
        <div>
          <div class="brand">Workout <span>Tracker</span></div>
          <div class="muted">${titles[view]}</div>
        </div>
        <button data-view="backup" class="data-button ${view === "backup" ? "active-ghost" : ""}">
          Data ${renderSyncBadge()}
        </button>
      </div>
      <div class="toggle profile-toggle">
        ${PROFILES.map(
          (item) =>
            `<button data-profile="${item.id}" class="${item.id === profileId ? "active" : ""}">${item.name}</button>`,
        ).join("")}
      </div>
    </header>
    <nav class="nav">
      <button data-view="today" class="${view === "today" || view === "workout" ? "active" : ""}">Train</button>
      <button data-view="history" class="${view === "history" ? "active" : ""}">History</button>
      <button data-view="calendar" class="${view === "calendar" ? "active" : ""}">Calendar</button>
      <button data-view="progress" class="${view === "progress" ? "active" : ""}">Progress</button>
    </nav>
    ${
      view === "today"
        ? renderToday()
        : view === "workout"
          ? renderWorkout()
          : view === "history"
            ? renderHistory()
            : view === "calendar"
              ? renderCalendar()
              : view === "progress"
                ? renderProgress()
                : renderBackup()
    }
  `;
  updateClocks();
}

function bind(): void {
  // Tapping the Shortcut link box selects all of it, ready to copy.
  root.addEventListener("focusin", (event) => {
    const field = event.target;
    if (field instanceof HTMLTextAreaElement && field.dataset.selectAll != null) {
      window.setTimeout(() => field.setSelectionRange(0, field.value.length), 0);
    }
  });
  // Any tap mid-workout readies the chime and retakes the screen lock if iOS refused or dropped it.
  root.addEventListener("click", () => {
    if (!activeWorkout) return;
    unlockSound();
    syncScreenLock();
  });
  root.addEventListener("click", async (event) => {
    const target = (event.target as HTMLElement).closest("button");
    if (!(target instanceof HTMLElement)) return;

    if (target.dataset.profile) {
      if (target.dataset.profile === profileId) return;
      location.hash = target.dataset.profile;
      return;
    }

    const nextView = target.dataset.view as View | undefined;
    if (nextView) {
      view = nextView === "today" && activeWorkout ? "workout" : nextView;
      render();
      if (view === "backup") void loadShortcutUrl();
      return;
    }

    if (target.dataset.calDate) {
      openCalendarDate(target.dataset.calDate);
      return;
    }

    if (target.dataset.calShift) {
      const next = shiftMonth(calendarYear, calendarMonth, Number(target.dataset.calShift));
      calendarYear = next.year;
      calendarMonth = next.month;
      render();
      return;
    }

    if (target.dataset.action === "plan-toggle") {
      planOpen = !planOpen;
      render();
      return;
    }

    if (target.dataset.stretchDate && target.dataset.stretchIndex != null) {
      await toggleStretch(target.dataset.stretchDate, Number(target.dataset.stretchIndex));
      return;
    }

    if (target.dataset.action === "deload-toggle") {
      await toggleDeload();
      return;
    }

    if (target.dataset.action === "steps-shortcut") {
      await loadShortcutUrl();
      render();
      return;
    }

    if (target.dataset.action === "steps-copy") {
      await copyShortcutUrl();
      return;
    }

    if (target.dataset.action === "steps-share") {
      try {
        await navigator.share({ title: "Shortcut link", text: shortcutUrl });
      } catch {
        /* share sheet closed */
      }
      return;
    }

    if (target.dataset.action === "steps-refresh") {
      stepsMessage = "Fetching steps…";
      render();
      stepsPulledAt = 0;
      await refreshSteps(true);
      const latest = Object.keys(steps).sort().pop();
      stepsMessage = stepsError
        ? stepsError
        : latest
          ? `Steps up to ${dayDate(latest)}: ${formatSteps(steps[latest])}.`
          : "The Sheet has no steps for this profile yet. Run the Log Steps Shortcut once; its result should say \"saved\":1. If it says \"app\":\"workout-tracker-sync\", deploy a new version of the script.";
      render();
      return;
    }

    if (target.dataset.monthDate) {
      selectedCalendarDate = target.dataset.monthDate;
      render();
      return;
    }

    if (target.dataset.start) {
      await startWorkout(target.dataset.start);
      return;
    }

    if (target.dataset.range) {
      progressRange = Number(target.dataset.range);
      render();
      return;
    }

    if (target.dataset.metric) {
      progressMetric = target.dataset.metric === "top" ? "top" : "e1rm";
      render();
      return;
    }

    if (target.dataset.milestone) {
      await toggleMilestone(target.dataset.milestone);
      return;
    }

    if (target.dataset.toggleExercise) {
      const exercise = exerciseById(target.dataset.toggleExercise);
      if (exercise) collapsedOverride[exercise.id] = !isCollapsed(exercise);
      render();
      return;
    }

    if (target.dataset.action === "sync-connect") {
      await connectFromForm();
      return;
    }

    if (target.dataset.action === "sync-now") {
      syncMessage = "";
      await flushNow();
      render();
      return;
    }

    if (target.dataset.action === "sync-restore") {
      await restoreNow();
      return;
    }

    if (target.dataset.action === "sync-resend") {
      syncMessage = "Resending every workout on this phone…";
      render();
      await resendEverything();
      syncMessage = "";
      render();
      return;
    }

    if (target.dataset.action === "sync-link" && syncConfig) {
      const link = setupLink(syncConfig, profileId);
      try {
        await navigator.clipboard.writeText(link);
        syncMessage = "Setup link copied. Open it on the other phone. It contains the sync password, so only send it to yourself.";
      } catch {
        window.prompt("Copy this setup link:", link);
        syncMessage = "";
      }
      render();
      return;
    }

    if (target.dataset.action === "sync-disconnect") {
      if (!confirm("Stop syncing this phone? Data already in the Sheet stays there.")) return;
      await disconnectSheet();
      syncConfig = null;
      syncMessage = "";
      render();
      return;
    }

    if (target.dataset.action === "resume") {
      await resumeWorkout();
      return;
    }

    if (target.dataset.action === "finish") {
      await finishWorkout();
      return;
    }

    if (target.dataset.action === "cancel") {
      await cancelWorkout();
      return;
    }

    if (target.dataset.fixFinish) {
      await fixFinishTime(target.dataset.fixFinish);
      return;
    }

    if (target.dataset.deleteWorkout) {
      await removeHistoryWorkout(target.dataset.deleteWorkout);
      return;
    }

    if (target.dataset.action === "rest-minus" && rest) {
      rest.prescribed = Math.max(15, rest.prescribed - 15);
      await persistRest();
      render();
      return;
    }

    if (target.dataset.action === "rest-plus" && rest) {
      rest.prescribed += 15;
      // More time after the alert means a new alert when that runs out.
      if (remainingSeconds(rest) > 0) {
        setAlertedRest(0);
        hideRestFlash();
      }
      syncScreenLock();
      await persistRest();
      render();
      return;
    }

    if (target.dataset.action === "rest-skip") {
      await clearRest();
      render();
      return;
    }

    if (target.dataset.complete && target.dataset.set) {
      const exercise = sessionExercises().find((item) => item.id === target.dataset.complete);
      if (exercise) await completeSet(exercise, Number(target.dataset.set));
      return;
    }

    if (target.dataset.setCount && target.dataset.countDelta) {
      const exercise = sessionExercises().find((item) => item.id === target.dataset.setCount);
      if (exercise) await changeSetCount(exercise, Number(target.dataset.countDelta));
      return;
    }

    if (target.dataset.noteToggle) {
      const id = target.dataset.noteToggle;
      if (openNotes.has(id)) {
        openNotes.delete(id);
        await saveNotes();
      } else {
        openNotes.add(id);
      }
      render();
      if (openNotes.has(id)) {
        const field = root.querySelector<HTMLTextAreaElement>(`textarea[data-note="${id}"]`);
        if (field) {
          growNote(field);
          field.focus();
        }
      }
      return;
    }

    if (target.dataset.step && target.dataset.delta) {
      const row = target.closest(".set-row");
      if (!(row instanceof HTMLElement) || !row.dataset.exercise || row.dataset.set == null) return;
      const key = draftKey(row.dataset.exercise, Number(row.dataset.set));
      const draft = drafts[key];
      const delta = Number(target.dataset.delta);
      const field = target.dataset.step === "weight" ? "weight" : "reps";
      touchedDrafts.add(key);
      if (field === "weight") {
        const next = Math.round((draft.weight + delta) * 2) / 2;
        const exercise = sessionExercises().find((item) => item.id === row.dataset.exercise);
        draft.weight = exercise?.assisted ? next : Math.max(0, next);
      } else {
        draft.reps = Math.max(0, draft.reps + delta);
      }
      // Update just this input; a full render would jump the page and drop focus.
      const input = row.querySelector<HTMLInputElement>(`input[data-field="${field}"]`);
      if (input) input.value = String(draft[field]);
      return;
    }

    if (target.dataset.action === "export") {
      const payload = await exportBackup(profileId);
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `workout-backup-${todayDate()}.json`;
      link.click();
      URL.revokeObjectURL(url);
      return;
    }

    if (target.dataset.action === "import") {
      root.querySelector<HTMLInputElement>("#import-file")?.click();
    }
  });

  const tipTarget = (event: Event) => (event.target as Element | null)?.closest?.(".chart-hit") ?? null;
  root.addEventListener("pointerover", (event) => {
    const hit = tipTarget(event);
    if (hit) showChartTip(hit);
  });
  root.addEventListener("pointerout", (event) => {
    const hit = tipTarget(event);
    const next = (event as PointerEvent).relatedTarget as Element | null;
    if (hit && !hit.contains(next)) hideChartTip();
  });
  root.addEventListener("focusin", (event) => {
    const hit = tipTarget(event);
    if (hit) showChartTip(hit);
    // Select the whole number so typing replaces it instead of appending on the iPhone keypad.
    const field = event.target;
    if (field instanceof HTMLInputElement && field.dataset.field) {
      requestAnimationFrame(() => field.select());
    }
  });
  root.addEventListener("focusout", () => hideChartTip());

  root.addEventListener("input", (event) => {
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement) || !field.dataset.note || !activeWorkout) return;
    activeWorkout.notes = { ...activeWorkout.notes, [field.dataset.note]: field.value };
    growNote(field);
  });

  root.addEventListener("change", async (event) => {
    const target = event.target;
    if (target instanceof HTMLSelectElement && target.id === "progress-exercise") {
      progressExercise = target.value;
      render();
      return;
    }
    if (target instanceof HTMLSelectElement && target.dataset.swap) {
      await swapExercise(target.dataset.swap, target.value);
      return;
    }
    if (target instanceof HTMLTextAreaElement && target.dataset.note) {
      await saveNotes();
      return;
    }
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id === "import-file" && target.files?.[0]) {
      try {
        const text = await target.files[0].text();
        let payload;
        try {
          payload = validateBackup(JSON.parse(text));
        } catch {
          window.alert("That file is not a valid Workout Tracker backup.");
          return;
        }
        const name = profileById(payload.profileId).name;
        const ok = confirm(
          `Replace all of ${name}'s history on this phone with the ${payload.workouts.length} workouts in this file? This cannot be undone.`,
        );
        if (!ok) return;
        await importBackup(payload);
        scheduleSync(0);
        await refresh();
        view = "history";
        render();
      } finally {
        target.value = "";
      }
      return;
    }
    const row = target.closest(".set-row");
    if (!(row instanceof HTMLElement) || !row.dataset.exercise || row.dataset.set == null) return;
    const key = draftKey(row.dataset.exercise, Number(row.dataset.set));
    const value = Number(target.value);
    touchedDrafts.add(key);
    if (target.dataset.field === "weight") drafts[key].weight = Number.isFinite(value) ? value : 0;
    if (target.dataset.field === "reps") drafts[key].reps = Number.isFinite(value) ? value : 0;
  });
}

async function onHashChange(): Promise<void> {
  if (parseSetupHash(location.hash)) {
    await connectFromSetupHash();
  }
  const next = resolveProfileId();
  if (next === profileId) return;
  view = "today";
  drafts = {};
  shortcutUrl = "";
  stepsMessage = "";
  syncMessage = "";
  planOpen = false;
  rest = null;
  hideRestFlash();
  await refresh();
  if (settings.activeWorkoutId) view = "workout";
  render();
  stepsPulledAt = 0;
  void refreshSteps();
}

const VIEW_KEY = "workout-tracker:view";
const RESTORABLE_VIEWS: View[] = ["today", "history", "calendar", "progress", "backup"];

// iOS often reloads a home-screen app after it sits in the background; come back to the same tab.
function rememberView(): void {
  try {
    sessionStorage.setItem(VIEW_KEY, view);
  } catch {
    /* private mode */
  }
}

function restoredView(): View {
  try {
    const saved = sessionStorage.getItem(VIEW_KEY) as View | null;
    if (saved && RESTORABLE_VIEWS.includes(saved)) return saved;
  } catch {
    /* private mode */
  }
  return "today";
}

export async function startApp(): Promise<void> {
  await refresh();
  view = settings.activeWorkoutId ? "workout" : restoredView();
  bind();
  render();
  void requestPersistentStorage();
  onSyncChange(updateSyncIndicators);
  startSyncLoop();
  await connectFromSetupHash();
  void refreshSteps();
  if (view === "backup") void loadShortcutUrl();
  window.addEventListener("hashchange", () => {
    void onHashChange();
  });
  window.clearInterval(timerHandle);
  timerHandle = window.setInterval(() => {
    tick();
  }, 1000);
  window.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    syncScreenLock();
    tick();
    void refreshSteps();
  });
  window.addEventListener("pageshow", () => {
    syncScreenLock();
    tick();
  });
}
