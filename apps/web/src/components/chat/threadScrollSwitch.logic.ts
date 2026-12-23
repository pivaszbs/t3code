import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

export const MAX_PRELOAD_THREADS = 8;
export const PULL_RELEASE_THRESHOLD = 96;
export const PULL_COMMIT_THRESHOLD = 156;
export const PULL_MAX_VISUAL_OFFSET = 112;
const HORIZONTAL_COMMIT_FRACTION = 0.22;
const HORIZONTAL_IMMEDIATE_COMMIT_FRACTION = 0.32;
const HORIZONTAL_MIN_COMMIT_PX = 120;
const HORIZONTAL_MAX_COMMIT_PX = 180;
export const HORIZONTAL_MIN_IMMEDIATE_COMMIT_PX = 180;
export const HORIZONTAL_MAX_IMMEDIATE_COMMIT_PX = 280;
const HORIZONTAL_EDGE_MAX_OFFSET = 52;
export const GESTURE_END_IDLE_MS = 220;
export const WHEEL_VERTICAL_IDLE_MS = 180;
export const WHEEL_HORIZONTAL_IDLE_MS = 160;
export const POST_COMMIT_COOLDOWN_MS = 350;
export const BOTTOM_LANDING_ABSORB_MS = 240;
const MOMENTUM_SAMPLE_SIZE = 5;

export interface ThreadScrollTarget {
  readonly environmentId: EnvironmentThreadShell["environmentId"];
  readonly threadId: EnvironmentThreadShell["id"];
  readonly title: string;
  readonly projectTitle: string;
}

export interface ThreadScrollNeighbours {
  readonly next: ThreadScrollTarget | null;
  readonly olderInProject: ThreadScrollTarget | null;
  readonly newerInProject: ThreadScrollTarget | null;
  readonly preloadTargets: ReadonlyArray<ThreadScrollTarget>;
}

export interface PeekPreviewMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}

function timestampMs(iso: string | null | undefined): number {
  return iso ? Date.parse(iso) || 0 : 0;
}

export function deriveThreadScrollNeighbours(input: {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly currentRef: ScopedThreadRef | null;
  readonly now: string;
}): ThreadScrollNeighbours {
  const { shells, projects, currentRef, now } = input;
  if (currentRef === null) {
    return { next: null, olderInProject: null, newerInProject: null, preloadTargets: [] };
  }

  const projectTitles = new Map<string, string>();
  for (const project of projects) {
    projectTitles.set(`${project.environmentId}\n${project.id}`, project.title);
  }

  const threads = shells
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.settledOverride !== "settled" &&
        !effectiveSnoozed(thread, { now }) &&
        !isProviderNativeSubagentThread(thread.source),
    )
    .toSorted(
      (left, right) =>
        timestampMs(right.latestUserMessageAt ?? right.updatedAt) -
        timestampMs(left.latestUserMessageAt ?? left.updatedAt),
    );

  const index = threads.findIndex(
    (thread) =>
      thread.id === currentRef.threadId && thread.environmentId === currentRef.environmentId,
  );
  const current = threads[index];
  if (current === undefined) {
    return { next: null, olderInProject: null, newerInProject: null, preloadTargets: [] };
  }

  const toTarget = (thread: EnvironmentThreadShell | undefined): ThreadScrollTarget | null =>
    thread === undefined
      ? null
      : {
          environmentId: thread.environmentId,
          threadId: thread.id,
          title: thread.title,
          projectTitle: projectTitles.get(`${thread.environmentId}\n${thread.projectId}`) ?? "",
        };

  const others = [...threads.slice(index + 1), ...threads.slice(0, index)];
  const inProject = threads.filter(
    (thread) =>
      thread.environmentId === current.environmentId && thread.projectId === current.projectId,
  );
  const projectIndex = inProject.indexOf(current);

  const next = toTarget(others[0]);
  const olderInProject = toTarget(inProject[projectIndex + 1]);
  const newerInProject = toTarget(inProject[projectIndex - 1]);

  const preloadCandidates = [
    olderInProject,
    newerInProject,
    next,
    toTarget(inProject[projectIndex + 2]),
    toTarget(inProject[projectIndex - 2]),
    ...others.slice(1).map((thread) => toTarget(thread)),
  ];
  const seenKeys = new Set<string>();
  const preloadTargets: ThreadScrollTarget[] = [];
  for (const candidate of preloadCandidates) {
    if (candidate === null) continue;
    const key = `${candidate.environmentId}\n${candidate.threadId}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    preloadTargets.push(candidate);
    if (preloadTargets.length >= MAX_PRELOAD_THREADS) break;
  }

  return {
    next,
    olderInProject,
    newerInProject,
    preloadTargets,
  };
}

export interface WheelDeltaInput {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly shiftKey: boolean;
}

const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

export function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === DOM_DELTA_LINE) return delta * 16;
  if (deltaMode === DOM_DELTA_PAGE) return delta * Math.max(1, pageSize);
  if (deltaMode === DOM_DELTA_PIXEL) return delta;
  return delta;
}

/**
 * Extracts horizontal scroll delta in pixels. On macOS mice without a tilt wheel,
 * Shift + vertical scroll wheel maps `deltaY` to horizontal movement.
 */
export function resolveHorizontalWheelDelta(event: WheelDeltaInput, viewportWidth: number): number {
  const dx = normalizeWheelDelta(event.deltaX, event.deltaMode, viewportWidth);
  if (Math.abs(dx) > 0) return dx;
  if (event.shiftKey) {
    return normalizeWheelDelta(event.deltaY, event.deltaMode, viewportWidth);
  }
  return 0;
}

export function resolveVerticalWheelDelta(
  event: Pick<WheelDeltaInput, "deltaY" | "deltaMode">,
  viewportHeight: number,
): number {
  return normalizeWheelDelta(event.deltaY, event.deltaMode, viewportHeight);
}

export function isTimelineAtEnd(
  scrollElement: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight"> | null,
  tolerance = 2,
): boolean {
  if (scrollElement === null) return true;
  return (
    scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight <= tolerance
  );
}

export function rubberBandPull(
  rawOverscroll: number,
  maxVisualOffset = PULL_MAX_VISUAL_OFFSET,
): number {
  if (rawOverscroll <= 0) return 0;
  return maxVisualOffset * (1 - Math.exp(-rawOverscroll / 180));
}

export function resolveHorizontalCommitThreshold(viewportWidth: number): number {
  const safeWidth = Math.max(1, viewportWidth);
  return Math.max(
    HORIZONTAL_MIN_COMMIT_PX,
    Math.min(HORIZONTAL_MAX_COMMIT_PX, safeWidth * HORIZONTAL_COMMIT_FRACTION),
  );
}

export function resolveHorizontalImmediateCommitThreshold(viewportWidth: number): number {
  const safeWidth = Math.max(1, viewportWidth);
  return Math.max(
    HORIZONTAL_MIN_IMMEDIATE_COMMIT_PX,
    Math.min(HORIZONTAL_MAX_IMMEDIATE_COMMIT_PX, safeWidth * HORIZONTAL_IMMEDIATE_COMMIT_FRACTION),
  );
}

/**
 * macOS momentum after the fingers lift decays by a near-constant ratio per
 * event; finger movement is noisier. Deltas are positive magnitudes along the
 * active scroll direction.
 */
export function isWheelMomentumTail(deltas: readonly number[]): boolean {
  if (deltas.length < MOMENTUM_SAMPLE_SIZE) return false;
  const recent = deltas.slice(-MOMENTUM_SAMPLE_SIZE);
  if (recent.some((delta) => delta <= 0)) return false;
  const ratios = recent.slice(1).map((delta, index) => delta / recent[index]!);
  return (
    ratios.every((ratio) => ratio >= 0.7 && ratio < 1) &&
    Math.max(...ratios) - Math.min(...ratios) < 0.1
  );
}

export type ScrollSwitchGestureMode = "idle" | "scrolling" | "pulling" | "swiping" | "locked";

export interface ScrollSwitchGestureState {
  readonly mode: ScrollSwitchGestureMode;
  readonly rawPull: number;
  readonly rawTx: number;
  readonly lockedAxis: "vertical" | "horizontal" | null;
  readonly lockedUntil: number;
  readonly lastWheelAt: number;
  readonly lastNotAtBottomAt: number;
  readonly recentDeltas: ReadonlyArray<number>;
  readonly swipeDeltaSign: -1 | 0 | 1;
}

export interface ScrollSwitchWheelStepInput {
  readonly now: number;
  readonly rawDx: number;
  readonly rawDy: number;
  readonly shiftKey: boolean;
  readonly stageWidth: number;
  readonly atBottom: boolean;
  readonly transitioning: boolean;
  readonly hasNext: boolean;
  readonly hasOlderInProject: boolean;
  readonly hasNewerInProject: boolean;
  readonly hasScrollableXAncestor: () => boolean;
  readonly hasScrollableYAncestor: () => boolean;
}

export type ScrollSwitchWheelEffect =
  | { readonly kind: "none" }
  | { readonly kind: "update-pull"; readonly armed: boolean }
  | { readonly kind: "cancel-pull" }
  | { readonly kind: "update-swipe" }
  | { readonly kind: "cancel-swipe" }
  | { readonly kind: "commit-pull" }
  | { readonly kind: "commit-horizontal"; readonly direction: "older" | "newer" };

export interface ScrollSwitchWheelStepResult {
  readonly state: ScrollSwitchGestureState;
  readonly preventDefault: boolean;
  readonly effect: ScrollSwitchWheelEffect;
  readonly nextIdleTimerMs: number | null;
}

export interface ScrollSwitchIdleInput {
  readonly now: number;
  readonly stageWidth: number;
  readonly transitioning: boolean;
  readonly hasNext: boolean;
  readonly hasOlderInProject: boolean;
  readonly hasNewerInProject: boolean;
}

export interface ScrollSwitchIdleResult {
  readonly state: ScrollSwitchGestureState;
  readonly effect: ScrollSwitchWheelEffect;
  readonly nextIdleTimerMs: number | null;
}

/** Creates the initial idle state for discrete wheel-based thread switching. */
export function createInitialScrollSwitchGestureState(): ScrollSwitchGestureState {
  return {
    mode: "idle",
    rawPull: 0,
    rawTx: 0,
    lockedAxis: null,
    lockedUntil: 0,
    lastWheelAt: 0,
    lastNotAtBottomAt: 0,
    recentDeltas: [],
    swipeDeltaSign: 0,
  };
}

/** Records that the timeline scroll container was observed away from the bottom. */
export function recordTimelineNotAtBottom(
  state: ScrollSwitchGestureState,
  now: number,
): ScrollSwitchGestureState {
  return {
    ...state,
    lastNotAtBottomAt: now,
  };
}

/** Returns remaining milliseconds before a locked gesture can unlock back to idle. */
export function remainingGestureUnlockMs(state: ScrollSwitchGestureState, now: number): number {
  return Math.max(0, Math.max(state.lastWheelAt + GESTURE_END_IDLE_MS, state.lockedUntil) - now);
}

function resetToIdle(state: ScrollSwitchGestureState): ScrollSwitchGestureState {
  return {
    ...state,
    mode: "idle",
    rawPull: 0,
    rawTx: 0,
    lockedAxis: null,
    lockedUntil: 0,
    recentDeltas: [],
    swipeDeltaSign: 0,
  };
}

function lockAfterCommit(
  state: ScrollSwitchGestureState,
  axis: "vertical" | "horizontal",
  now: number,
): ScrollSwitchGestureState {
  return {
    ...state,
    mode: "locked",
    rawPull: 0,
    rawTx: 0,
    lockedAxis: axis,
    lockedUntil: now + POST_COMMIT_COOLDOWN_MS,
    lastWheelAt: now,
    recentDeltas: [],
    swipeDeltaSign: 0,
  };
}

function lockAfterMomentumCancel(
  state: ScrollSwitchGestureState,
  axis: "vertical" | "horizontal",
  now: number,
): ScrollSwitchGestureState {
  return {
    ...state,
    mode: "locked",
    rawPull: 0,
    rawTx: 0,
    lockedAxis: axis,
    lockedUntil: now,
    lastWheelAt: now,
    recentDeltas: [],
    swipeDeltaSign: 0,
  };
}

function stepLockedWheel(
  state: ScrollSwitchGestureState,
  input: ScrollSwitchWheelStepInput,
): ScrollSwitchWheelStepResult {
  const { now, rawDx, rawDy, atBottom } = input;
  if (state.lockedAxis === "vertical" && rawDy < -6 && Math.abs(rawDy) > Math.abs(rawDx)) {
    return {
      state: {
        ...resetToIdle(state),
        mode: "scrolling",
        lastWheelAt: now,
      },
      preventDefault: false,
      effect: { kind: "none" },
      nextIdleTimerMs: GESTURE_END_IDLE_MS,
    };
  }
  if (
    state.lockedAxis === "horizontal" &&
    Math.abs(rawDy) > Math.abs(rawDx) * 2 &&
    (rawDy < -8 || (rawDy > 8 && !atBottom))
  ) {
    return {
      state: {
        ...resetToIdle(state),
        mode: "scrolling",
        lastWheelAt: now,
        lastNotAtBottomAt: !atBottom ? now : state.lastNotAtBottomAt,
      },
      preventDefault: false,
      effect: { kind: "none" },
      nextIdleTimerMs: GESTURE_END_IDLE_MS,
    };
  }
  const nextState: ScrollSwitchGestureState = {
    ...state,
    lastWheelAt: rawDx !== 0 || rawDy !== 0 ? now : state.lastWheelAt,
  };
  return {
    state: nextState,
    preventDefault: true,
    effect: { kind: "none" },
    nextIdleTimerMs: Math.max(1, remainingGestureUnlockMs(nextState, now)),
  };
}

function stepHorizontalSwipe(
  state: ScrollSwitchGestureState,
  input: ScrollSwitchWheelStepInput,
): ScrollSwitchWheelStepResult {
  const { now, rawDx, stageWidth, hasOlderInProject, hasNewerInProject } = input;
  if (state.mode === "swiping" && rawDx === 0) {
    return {
      state: { ...state, lastWheelAt: now },
      preventDefault: true,
      effect: { kind: "update-swipe" },
      nextIdleTimerMs: WHEEL_HORIZONTAL_IDLE_MS,
    };
  }
  if (state.mode === "idle" && input.hasScrollableXAncestor()) {
    return {
      state: {
        ...state,
        mode: "scrolling",
        lastWheelAt: now,
      },
      preventDefault: false,
      effect: { kind: "none" },
      nextIdleTimerMs: GESTURE_END_IDLE_MS,
    };
  }

  const deltaTx = -Math.max(-72, Math.min(72, rawDx));
  const nextSign = state.rawTx + deltaTx;
  const hasTargetInDeltaDir =
    nextSign < 0 ? hasOlderInProject : nextSign > 0 ? hasNewerInProject : false;
  const nextRawTx = hasTargetInDeltaDir
    ? Math.max(-stageWidth, Math.min(stageWidth, nextSign))
    : Math.max(
        -HORIZONTAL_EDGE_MAX_OFFSET,
        Math.min(HORIZONTAL_EDGE_MAX_OFFSET, state.rawTx + deltaTx * 0.18),
      );
  const direction: "older" | "newer" = nextRawTx < 0 ? "older" : "newer";
  const hasTarget = direction === "older" ? hasOlderInProject : hasNewerInProject;
  const deltaSign: -1 | 1 = rawDx > 0 ? 1 : -1;
  const absDx = Math.abs(rawDx);
  const nextRecentDeltas =
    deltaSign === state.swipeDeltaSign
      ? [...state.recentDeltas.slice(-(MOMENTUM_SAMPLE_SIZE - 1)), absDx]
      : [absDx];

  if (hasTarget && Math.abs(nextRawTx) >= resolveHorizontalImmediateCommitThreshold(stageWidth)) {
    return {
      state: lockAfterCommit(state, "horizontal", now),
      preventDefault: true,
      effect: { kind: "commit-horizontal", direction },
      nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
    };
  }

  if (isWheelMomentumTail(nextRecentDeltas)) {
    if (hasTarget && Math.abs(nextRawTx) >= resolveHorizontalCommitThreshold(stageWidth)) {
      return {
        state: lockAfterCommit(state, "horizontal", now),
        preventDefault: true,
        effect: { kind: "commit-horizontal", direction },
        nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
      };
    }
    return {
      state: lockAfterMomentumCancel(state, "horizontal", now),
      preventDefault: true,
      effect: { kind: "cancel-swipe" },
      nextIdleTimerMs: GESTURE_END_IDLE_MS,
    };
  }

  return {
    state: {
      ...state,
      mode: "swiping",
      rawTx: nextRawTx,
      lastWheelAt: now,
      recentDeltas: nextRecentDeltas,
      swipeDeltaSign: deltaSign,
    },
    preventDefault: true,
    effect: { kind: "update-swipe" },
    nextIdleTimerMs: WHEEL_HORIZONTAL_IDLE_MS,
  };
}

function stepVerticalPull(
  state: ScrollSwitchGestureState,
  input: ScrollSwitchWheelStepInput,
): ScrollSwitchWheelStepResult {
  const { now, rawDy, atBottom, hasNext } = input;
  if (rawDy === 0) {
    if (state.mode === "pulling") {
      return {
        state: { ...state, lastWheelAt: now },
        preventDefault: true,
        effect: { kind: "update-pull", armed: state.rawPull >= PULL_RELEASE_THRESHOLD && hasNext },
        nextIdleTimerMs: WHEEL_VERTICAL_IDLE_MS,
      };
    }
    return {
      state,
      preventDefault: false,
      effect: { kind: "none" },
      nextIdleTimerMs: null,
    };
  }

  if (state.mode === "pulling" && rawDy < 0) {
    const nextRawPull = Math.max(0, state.rawPull + Math.max(-72, rawDy));
    if (nextRawPull === 0) {
      return {
        state: {
          ...resetToIdle(state),
          mode: "scrolling",
          lastWheelAt: now,
        },
        preventDefault: true,
        effect: { kind: "cancel-pull" },
        nextIdleTimerMs: GESTURE_END_IDLE_MS,
      };
    }
    return {
      state: {
        ...state,
        mode: "pulling",
        rawPull: nextRawPull,
        recentDeltas: [],
        lastWheelAt: now,
      },
      preventDefault: true,
      effect: { kind: "update-pull", armed: nextRawPull >= PULL_RELEASE_THRESHOLD && hasNext },
      nextIdleTimerMs: WHEEL_VERTICAL_IDLE_MS,
    };
  }

  if (
    state.mode === "idle" &&
    (!atBottom ||
      rawDy <= 0 ||
      input.hasScrollableYAncestor() ||
      (state.lastNotAtBottomAt > 0 && now - state.lastNotAtBottomAt < BOTTOM_LANDING_ABSORB_MS))
  ) {
    return {
      state: {
        ...state,
        mode: "scrolling",
        lastWheelAt: now,
        lastNotAtBottomAt: !atBottom ? now : state.lastNotAtBottomAt,
      },
      preventDefault: false,
      effect: { kind: "none" },
      nextIdleTimerMs: GESTURE_END_IDLE_MS,
    };
  }

  const clampedDy = Math.min(52, rawDy);
  const nextRawPull = Math.min(PULL_COMMIT_THRESHOLD + 40, state.rawPull + clampedDy);
  const nextRecentDeltas = [...state.recentDeltas.slice(-(MOMENTUM_SAMPLE_SIZE - 1)), rawDy];

  if (nextRawPull >= PULL_COMMIT_THRESHOLD && hasNext) {
    return {
      state: lockAfterCommit(state, "vertical", now),
      preventDefault: true,
      effect: { kind: "commit-pull" },
      nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
    };
  }

  if (isWheelMomentumTail(nextRecentDeltas)) {
    if (nextRawPull >= PULL_RELEASE_THRESHOLD && hasNext) {
      return {
        state: lockAfterCommit(state, "vertical", now),
        preventDefault: true,
        effect: { kind: "commit-pull" },
        nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
      };
    }
    return {
      state: lockAfterMomentumCancel(state, "vertical", now),
      preventDefault: true,
      effect: { kind: "cancel-pull" },
      nextIdleTimerMs: GESTURE_END_IDLE_MS,
    };
  }

  return {
    state: {
      ...state,
      mode: "pulling",
      rawPull: nextRawPull,
      lastWheelAt: now,
      recentDeltas: nextRecentDeltas,
    },
    preventDefault: true,
    effect: { kind: "update-pull", armed: nextRawPull >= PULL_RELEASE_THRESHOLD && hasNext },
    nextIdleTimerMs: WHEEL_VERTICAL_IDLE_MS,
  };
}

/**
 * Advances the discrete wheel-gesture state machine for one `wheel` event so
 * each scroll/pull/swipe gesture performs at most one thread switch.
 */
export function stepScrollSwitchWheel(
  state: ScrollSwitchGestureState,
  input: ScrollSwitchWheelStepInput,
): ScrollSwitchWheelStepResult {
  let current = state;
  if (
    current.mode === "scrolling" &&
    current.lastWheelAt > 0 &&
    input.now - current.lastWheelAt >= GESTURE_END_IDLE_MS
  ) {
    current = resetToIdle(current);
  } else if (
    current.mode === "locked" &&
    !input.transitioning &&
    remainingGestureUnlockMs(current, input.now) === 0
  ) {
    current = resetToIdle(current);
  }

  if (input.transitioning) {
    const nextState: ScrollSwitchGestureState = {
      ...current,
      mode: "locked",
      rawPull: 0,
      rawTx: 0,
      recentDeltas: [],
      swipeDeltaSign: 0,
      lastWheelAt: input.rawDx !== 0 || input.rawDy !== 0 ? input.now : current.lastWheelAt,
    };
    return {
      state: nextState,
      preventDefault: true,
      effect: { kind: "none" },
      nextIdleTimerMs: Math.max(1, remainingGestureUnlockMs(nextState, input.now)),
    };
  }

  if (current.mode === "locked") {
    return stepLockedWheel(current, input);
  }

  if (current.mode === "scrolling") {
    return {
      state: {
        ...current,
        lastWheelAt: input.rawDx !== 0 || input.rawDy !== 0 ? input.now : current.lastWheelAt,
        lastNotAtBottomAt: !input.atBottom ? input.now : current.lastNotAtBottomAt,
      },
      preventDefault: false,
      effect: { kind: "none" },
      nextIdleTimerMs: GESTURE_END_IDLE_MS,
    };
  }

  if (input.rawDx === 0 && input.rawDy === 0) {
    if (current.mode === "pulling") {
      if (current.rawPull >= PULL_RELEASE_THRESHOLD && input.hasNext) {
        return {
          state: lockAfterCommit(current, "vertical", input.now),
          preventDefault: true,
          effect: { kind: "commit-pull" },
          nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
        };
      }
      return {
        state: { ...resetToIdle(current), lastWheelAt: input.now },
        preventDefault: true,
        effect: { kind: "cancel-pull" },
        nextIdleTimerMs: null,
      };
    }
    if (current.mode === "swiping") {
      const commitThreshold = resolveHorizontalCommitThreshold(input.stageWidth);
      const direction: "older" | "newer" = current.rawTx < 0 ? "older" : "newer";
      const hasTarget = direction === "older" ? input.hasOlderInProject : input.hasNewerInProject;
      if (hasTarget && Math.abs(current.rawTx) >= commitThreshold) {
        return {
          state: lockAfterCommit(current, "horizontal", input.now),
          preventDefault: true,
          effect: { kind: "commit-horizontal", direction },
          nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
        };
      }
      return {
        state: { ...resetToIdle(current), lastWheelAt: input.now },
        preventDefault: true,
        effect: { kind: "cancel-swipe" },
        nextIdleTimerMs: null,
      };
    }
    return {
      state: current,
      preventDefault: false,
      effect: { kind: "none" },
      nextIdleTimerMs: null,
    };
  }

  const horizontalIntent =
    current.mode === "swiping" ||
    (current.mode === "idle" &&
      Math.abs(input.rawDx) > 0 &&
      (input.shiftKey || Math.abs(input.rawDx) > Math.abs(input.rawDy) * 1.2));
  if (horizontalIntent) {
    return stepHorizontalSwipe(current, input);
  }

  return stepVerticalPull(current, input);
}

/**
 * Resolves an idle timer tick for the discrete wheel-gesture state machine:
 * commits or cancels released gestures, and unlocks scrolling/locked states
 * once the quiet period and post-commit cooldown have elapsed.
 */
export function stepScrollSwitchIdle(
  state: ScrollSwitchGestureState,
  input: ScrollSwitchIdleInput,
): ScrollSwitchIdleResult {
  const { now, stageWidth, transitioning, hasNext, hasOlderInProject, hasNewerInProject } = input;
  if (transitioning) {
    return { state, effect: { kind: "none" }, nextIdleTimerMs: null };
  }

  if (state.mode === "locked") {
    const remaining = remainingGestureUnlockMs(state, now);
    if (remaining > 0) {
      return { state, effect: { kind: "none" }, nextIdleTimerMs: remaining };
    }
    return { state: resetToIdle(state), effect: { kind: "none" }, nextIdleTimerMs: null };
  }

  if (state.mode === "scrolling") {
    const remaining =
      state.lastWheelAt > 0 ? Math.max(0, state.lastWheelAt + GESTURE_END_IDLE_MS - now) : 0;
    if (remaining > 0) {
      return { state, effect: { kind: "none" }, nextIdleTimerMs: remaining };
    }
    return { state: resetToIdle(state), effect: { kind: "none" }, nextIdleTimerMs: null };
  }

  if (state.mode === "pulling") {
    if (state.rawPull >= PULL_RELEASE_THRESHOLD && hasNext) {
      return {
        state: lockAfterCommit(state, "vertical", now),
        effect: { kind: "commit-pull" },
        nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
      };
    }
    return {
      state: resetToIdle(state),
      effect: { kind: "cancel-pull" },
      nextIdleTimerMs: null,
    };
  }

  if (state.mode === "swiping") {
    const commitThreshold = resolveHorizontalCommitThreshold(stageWidth);
    const direction: "older" | "newer" = state.rawTx < 0 ? "older" : "newer";
    const hasTarget = direction === "older" ? hasOlderInProject : hasNewerInProject;
    if (hasTarget && Math.abs(state.rawTx) >= commitThreshold) {
      return {
        state: lockAfterCommit(state, "horizontal", now),
        effect: { kind: "commit-horizontal", direction },
        nextIdleTimerMs: POST_COMMIT_COOLDOWN_MS,
      };
    }
    return {
      state: resetToIdle(state),
      effect: { kind: "cancel-swipe" },
      nextIdleTimerMs: null,
    };
  }

  return { state, effect: { kind: "none" }, nextIdleTimerMs: null };
}

const INTERACTIVE_OR_EDITOR_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], .cm-editor, .xterm, [role="dialog"], [data-slot="popover-content"]';

function isScrollableOverflow(overflow: string): boolean {
  return overflow === "auto" || overflow === "scroll" || overflow === "overlay";
}

export function hasScrollableAncestorInDirection(
  target: EventTarget | null,
  boundary: HTMLElement | null,
  axis: "x" | "y",
  delta: number,
): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(INTERACTIVE_OR_EDITOR_SELECTOR) !== null) return true;
  let current: Element | null = target;
  while (current !== null && current !== boundary) {
    if (current instanceof HTMLElement) {
      const style = window.getComputedStyle(current);
      if (axis === "x") {
        if (
          isScrollableOverflow(style.overflowX) &&
          current.scrollWidth > current.clientWidth + 1
        ) {
          if (delta < 0 && current.scrollLeft > 1) return true;
          if (delta > 0 && current.scrollLeft + current.clientWidth < current.scrollWidth - 1) {
            return true;
          }
        }
      } else if (
        isScrollableOverflow(style.overflowY) &&
        current.scrollHeight > current.clientHeight + 1
      ) {
        if (delta < 0 && current.scrollTop > 1) return true;
        if (delta > 0 && current.scrollTop + current.clientHeight < current.scrollHeight - 1) {
          return true;
        }
      }
    }
    current = current.parentElement;
  }
  return false;
}

export function extractPeekPreviewMessages(
  projection: OrchestrationV2ThreadProjection | null | undefined,
): ReadonlyArray<PeekPreviewMessage> {
  if (!projection) return [];
  const messages: PeekPreviewMessage[] = [];
  for (const message of projection.messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (message.workflowScript) continue;
    const trimmed = message.text.trim();
    if (trimmed.length === 0) continue;
    messages.push({
      id: message.id,
      role: message.role,
      text: trimmed.slice(0, 1200),
    });
  }
  return messages.slice(-4);
}
