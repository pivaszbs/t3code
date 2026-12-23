import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  BOTTOM_LANDING_ABSORB_MS,
  createInitialScrollSwitchGestureState,
  deriveThreadScrollNeighbours,
  extractPeekPreviewMessages,
  GESTURE_END_IDLE_MS,
  HORIZONTAL_MAX_IMMEDIATE_COMMIT_PX,
  HORIZONTAL_MIN_IMMEDIATE_COMMIT_PX,
  isTimelineAtEnd,
  isWheelMomentumTail,
  MAX_PRELOAD_THREADS,
  normalizeWheelDelta,
  POST_COMMIT_COOLDOWN_MS,
  PULL_COMMIT_THRESHOLD,
  PULL_MAX_VISUAL_OFFSET,
  PULL_RELEASE_THRESHOLD,
  recordTimelineNotAtBottom,
  resolveHorizontalCommitThreshold,
  resolveHorizontalImmediateCommitThreshold,
  resolveHorizontalWheelDelta,
  resolveVerticalWheelDelta,
  rubberBandPull,
  stepScrollSwitchIdle,
  stepScrollSwitchWheel,
  WHEEL_HORIZONTAL_IDLE_MS,
  WHEEL_VERTICAL_IDLE_MS,
} from "./threadScrollSwitch.logic";

const ENV_ID = EnvironmentId.make("env-1");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const NOW = "2026-06-01T12:00:00.000Z";

function makeProject(id: string, title: string): EnvironmentProject {
  const createdAt = "2026-06-01T00:00:00.000Z";
  return {
    environmentId: ENV_ID,
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: {
      instanceId: PROVIDER_ID,
      model: "gpt-5",
    },
    scripts: [],
    createdAt,
    updatedAt: createdAt,
  };
}

function makeShell(options: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly working?: boolean;
  readonly updatedAt: string;
  readonly latestUserMessageAt?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly settledOverride?: "settled" | "active" | null;
  readonly snoozedUntil?: string | null;
  readonly isSubagent?: boolean;
}): EnvironmentThreadShell {
  const threadId = ThreadId.make(options.id);
  const projectId = ProjectId.make(options.projectId);
  const createdDate = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
  const updatedDate = DateTime.makeUnsafe(options.updatedAt);
  const working = options.working ?? true;
  const latestUserMessageDate = options.latestUserMessageAt
    ? DateTime.makeUnsafe(options.latestUserMessageAt)
    : null;

  const source: OrchestrationV2ThreadShell = {
    id: threadId,
    projectId,
    title: options.title,
    providerInstanceId: PROVIDER_ID,
    modelSelection: {
      instanceId: PROVIDER_ID,
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: options.isSubagent ? "provider" : "web",
    branch: null,
    worktreePath: null,
    lineage: options.isSubagent
      ? {
          parentThreadId: ThreadId.make("parent-1"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("parent-1"),
        }
      : {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
    forkedFrom: null,
    activeProviderThreadId: null,
    status: working ? "running" : "idle",
    activeRunId: null,
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessageDate,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [PROVIDER_ID],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: createdDate,
    updatedAt: updatedDate,
    archivedAt: options.archivedAt ? DateTime.makeUnsafe(options.archivedAt) : null,
    settledOverride: options.settledOverride ?? null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: options.snoozedUntil ? DateTime.makeUnsafe(options.snoozedUntil) : null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    deletedAt: options.deletedAt ? DateTime.makeUnsafe(options.deletedAt) : null,
  };

  return {
    environmentId: ENV_ID,
    id: threadId,
    projectId,
    title: options.title,
    providerInstanceId: PROVIDER_ID,
    modelSelection: source.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: source.lineage,
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    activeProviderThreadId: null,
    workflowRun: null,
    handoff: null,
    latestRun: null,
    runtime: working
      ? {
          status: "running",
          activeRunId: null,
          providerInstanceId: PROVIDER_ID,
          providerName: "Codex",
          lastError: null,
          updatedAt: options.updatedAt,
        }
      : null,
    latestUserMessageAt: options.latestUserMessageAt ?? null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [PROVIDER_ID],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: options.updatedAt,
    archivedAt: options.archivedAt ?? null,
    settledOverride: options.settledOverride ?? null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: options.snoozedUntil ?? null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    deletedAt: options.deletedAt ?? null,
    source,
  };
}

describe("deriveThreadScrollNeighbours", () => {
  it("picks global next unsettled thread, idle or working, and non-wrapping same-project older/newer neighbours", () => {
    const projects = [makeProject("p1", "Alpha"), makeProject("p2", "Beta")];
    const shells = [
      makeShell({
        id: "t-newest-p1",
        projectId: "p1",
        title: "Newest P1",
        updatedAt: "2026-06-01T11:50:00.000Z",
        latestUserMessageAt: "2026-06-01T11:50:00.000Z",
      }),
      makeShell({
        id: "t-mid-p2",
        projectId: "p2",
        title: "Mid P2",
        updatedAt: "2026-06-01T11:40:00.000Z",
        latestUserMessageAt: "2026-06-01T11:40:00.000Z",
      }),
      makeShell({
        id: "t-mid-p1",
        projectId: "p1",
        title: "Mid P1",
        updatedAt: "2026-06-01T11:30:00.000Z",
        latestUserMessageAt: "2026-06-01T11:30:00.000Z",
      }),
      makeShell({
        id: "t-oldest-p1",
        projectId: "p1",
        title: "Oldest P1",
        updatedAt: "2026-06-01T11:20:00.000Z",
        latestUserMessageAt: "2026-06-01T11:20:00.000Z",
      }),
      makeShell({
        id: "t-idle-p2",
        projectId: "p2",
        title: "Idle P2",
        working: false,
        updatedAt: "2026-06-01T11:45:00.000Z",
      }),
      // Excluded threads
      makeShell({
        id: "t-snoozed",
        projectId: "p1",
        title: "Snoozed",
        updatedAt: "2026-06-01T11:58:00.000Z",
        snoozedUntil: "2026-06-02T00:00:00.000Z",
      }),
      makeShell({
        id: "t-settled",
        projectId: "p1",
        title: "Settled",
        updatedAt: "2026-06-01T11:57:00.000Z",
        settledOverride: "settled",
      }),
      makeShell({
        id: "t-subagent",
        projectId: "p1",
        title: "Subagent",
        updatedAt: "2026-06-01T11:56:00.000Z",
        isSubagent: true,
      }),
    ];

    const fromMidP1 = deriveThreadScrollNeighbours({
      shells,
      projects,
      currentRef: { environmentId: ENV_ID, threadId: ThreadId.make("t-mid-p1") },
      now: NOW,
    });
    expect(fromMidP1.next).toMatchObject({
      threadId: ThreadId.make("t-oldest-p1"),
      projectTitle: "Alpha",
    });
    expect(fromMidP1.newerInProject).toMatchObject({
      threadId: ThreadId.make("t-newest-p1"),
      projectTitle: "Alpha",
    });
    expect(fromMidP1.olderInProject).toMatchObject({
      threadId: ThreadId.make("t-oldest-p1"),
      projectTitle: "Alpha",
    });

    const fromNewestP1 = deriveThreadScrollNeighbours({
      shells,
      projects,
      currentRef: { environmentId: ENV_ID, threadId: ThreadId.make("t-newest-p1") },
      now: NOW,
    });
    expect(fromNewestP1.next).toMatchObject({
      threadId: ThreadId.make("t-idle-p2"),
      projectTitle: "Beta",
    });
    expect(fromNewestP1.newerInProject).toBeNull();
    expect(fromNewestP1.olderInProject).toMatchObject({
      threadId: ThreadId.make("t-mid-p1"),
    });

    // Global next wraps from oldest back to newest.
    const fromOldestP1 = deriveThreadScrollNeighbours({
      shells,
      projects,
      currentRef: { environmentId: ENV_ID, threadId: ThreadId.make("t-oldest-p1") },
      now: NOW,
    });
    expect(fromOldestP1.next).toMatchObject({
      threadId: ThreadId.make("t-newest-p1"),
    });
    expect(fromOldestP1.olderInProject).toBeNull();
  });

  it("caps preloadTargets", () => {
    const projects = [makeProject("p1", "Alpha")];
    const shells = [
      makeShell({
        id: "t-current-idle",
        projectId: "p1",
        title: "Current Idle",
        working: false,
        updatedAt: "2026-06-01T11:55:00.000Z",
      }),
      ...Array.from({ length: 12 }, (_, idx) =>
        makeShell({
          id: `t-${idx}`,
          projectId: "p1",
          title: `Thread ${idx}`,
          updatedAt: `2026-06-01T11:${String(50 - idx).padStart(2, "0")}:00.000Z`,
        }),
      ),
    ];

    const result = deriveThreadScrollNeighbours({
      shells,
      projects,
      currentRef: { environmentId: ENV_ID, threadId: ThreadId.make("t-current-idle") },
      now: NOW,
    });
    expect(result.next?.threadId).toBe(ThreadId.make("t-0"));
    expect(result.preloadTargets.length).toBe(MAX_PRELOAD_THREADS);
    expect(new Set(result.preloadTargets.map((t) => t.threadId)).size).toBe(MAX_PRELOAD_THREADS);
  });

  it("returns null neighbours when there is only one eligible thread", () => {
    const projects = [makeProject("p1", "Alpha")];
    const shells = [
      makeShell({
        id: "only",
        projectId: "p1",
        title: "Only",
        updatedAt: "2026-06-01T11:00:00.000Z",
      }),
    ];
    const result = deriveThreadScrollNeighbours({
      shells,
      projects,
      currentRef: { environmentId: ENV_ID, threadId: ThreadId.make("only") },
      now: NOW,
    });
    expect(result).toEqual({
      next: null,
      olderInProject: null,
      newerInProject: null,
      preloadTargets: [],
    });
  });
});

describe("wheel delta normalization & helpers", () => {
  it("normalizes pixel, line, and page wheel deltas", () => {
    expect(normalizeWheelDelta(24, 0, 800)).toBe(24);
    expect(normalizeWheelDelta(3, 1, 800)).toBe(48);
    expect(normalizeWheelDelta(-1, 2, 600)).toBe(-600);
  });

  it("maps Shift + deltaY to horizontal movement only when deltaX is zero", () => {
    expect(
      resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 30, deltaMode: 0, shiftKey: true }, 900),
    ).toBe(30);
    expect(
      resolveHorizontalWheelDelta({ deltaX: -18, deltaY: 30, deltaMode: 0, shiftKey: true }, 900),
    ).toBe(-18);
    expect(
      resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 30, deltaMode: 0, shiftKey: false }, 900),
    ).toBe(0);
    expect(resolveVerticalWheelDelta({ deltaY: 2, deltaMode: 1 }, 900)).toBe(32);
  });

  it("computes bottom detection, rubber-band resistance, and horizontal commit thresholds", () => {
    expect(isTimelineAtEnd(null)).toBe(true);
    expect(isTimelineAtEnd({ scrollTop: 798, scrollHeight: 1000, clientHeight: 200 })).toBe(true);
    expect(isTimelineAtEnd({ scrollTop: 790, scrollHeight: 1000, clientHeight: 200 })).toBe(false);

    expect(rubberBandPull(0)).toBe(0);
    expect(rubberBandPull(-20)).toBe(0);
    const small = rubberBandPull(40);
    const large = rubberBandPull(400);
    expect(small).toBeGreaterThan(0);
    expect(large).toBeGreaterThan(small);
    expect(large).toBeLessThanOrEqual(PULL_MAX_VISUAL_OFFSET);

    expect(resolveHorizontalCommitThreshold(400)).toBe(120);
    expect(resolveHorizontalCommitThreshold(700)).toBe(154);
    expect(resolveHorizontalCommitThreshold(1200)).toBe(180);

    expect(resolveHorizontalImmediateCommitThreshold(400)).toBe(HORIZONTAL_MIN_IMMEDIATE_COMMIT_PX);
    expect(resolveHorizontalImmediateCommitThreshold(700)).toBe(224);
    expect(resolveHorizontalImmediateCommitThreshold(1400)).toBe(
      HORIZONTAL_MAX_IMMEDIATE_COMMIT_PX,
    );
  });

  it("detects steady macOS momentum decay tails from unclamped positive wheel deltas", () => {
    expect(isWheelMomentumTail([40, 37, 34, 31.3, 28.8])).toBe(true);
    expect(isWheelMomentumTail([12, 18, 9, 15, 11])).toBe(false);
    expect(isWheelMomentumTail([30, 22, 20, 12, 11])).toBe(false);
    expect(isWheelMomentumTail([40, 37, 34])).toBe(false);
    expect(isWheelMomentumTail([40, 37, 34, 31, 0])).toBe(false);
  });
});

describe("scroll switch discrete gesture state machine", () => {
  const baseWheelInput = {
    rawDx: 0,
    rawDy: 0,
    shiftKey: false,
    stageWidth: 800,
    atBottom: true,
    transitioning: false,
    hasNext: true,
    hasOlderInProject: true,
    hasNewerInProject: true,
    hasScrollableXAncestor: () => false,
    hasScrollableYAncestor: () => false,
  };

  it("commits at most once across a vertical pull flick and 30 decaying momentum events, then allows a second switch after cooldown and idle", () => {
    let state = createInitialScrollSwitchGestureState();
    let now = 1000;
    let commits = 0;

    // 4 active finger pushes exceeding PULL_COMMIT_THRESHOLD (4 * 45 = 180 >= 156).
    for (let i = 0; i < 4; i++) {
      now += 16;
      const step = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDy: 45,
      });
      state = step.state;
      expect(step.preventDefault).toBe(true);
      if (step.effect.kind === "commit-pull") commits += 1;
    }
    expect(commits).toBe(1);
    expect(state.mode).toBe("locked");

    // 30 decaying macOS trackpad momentum ticks, first while transitioning then after transition finishes.
    for (let i = 0; i < 30; i++) {
      now += 16;
      const rawDy = 48 * 0.88 ** i;
      const step = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDy,
        transitioning: i < 8,
      });
      state = step.state;
      expect(step.preventDefault).toBe(true);
      expect(step.effect.kind).toBe("none");
      if (step.effect.kind === "commit-pull") commits += 1;
    }
    expect(commits).toBe(1);
    expect(state.mode).toBe("locked");

    // Wait past both GESTURE_END_IDLE_MS and POST_COMMIT_COOLDOWN_MS.
    now += Math.max(GESTURE_END_IDLE_MS, POST_COMMIT_COOLDOWN_MS) + 10;
    const idle = stepScrollSwitchIdle(state, {
      now,
      stageWidth: 800,
      transitioning: false,
      hasNext: true,
      hasOlderInProject: true,
      hasNewerInProject: true,
    });
    state = idle.state;
    expect(state.mode).toBe("idle");
    expect(idle.nextIdleTimerMs).toBeNull();

    // A fresh second pull gesture now commits once again.
    for (let i = 0; i < 4; i++) {
      now += 16;
      const step = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDy: 45,
      });
      state = step.state;
      if (step.effect.kind === "commit-pull") commits += 1;
    }
    expect(commits).toBe(2);
    expect(state.mode).toBe("locked");
  });

  it("commits once for continuous mouse wheel ticks past bottom and stays locked until silence", () => {
    let state = createInitialScrollSwitchGestureState();
    let now = 2000;
    let commits = 0;

    for (let i = 0; i < 12; i++) {
      now += 50;
      const step = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDy: 50,
      });
      state = step.state;
      expect(step.preventDefault).toBe(true);
      if (step.effect.kind === "commit-pull") commits += 1;
    }

    expect(commits).toBe(1);
    expect(state.mode).toBe("locked");

    // Idle check before GESTURE_END_IDLE_MS stays locked.
    const stillLocked = stepScrollSwitchIdle(state, {
      now: now + GESTURE_END_IDLE_MS - 20,
      stageWidth: 800,
      transitioning: false,
      hasNext: true,
      hasOlderInProject: true,
      hasNewerInProject: true,
    });
    expect(stillLocked.state.mode).toBe("locked");
    expect(stillLocked.nextIdleTimerMs).toBeGreaterThan(0);

    // After POST_COMMIT_COOLDOWN_MS and GESTURE_END_IDLE_MS of silence, unlocks.
    const unlocked = stepScrollSwitchIdle(state, {
      now: now + POST_COMMIT_COOLDOWN_MS + GESTURE_END_IDLE_MS,
      stageWidth: 800,
      transitioning: false,
      hasNext: true,
      hasOlderInProject: true,
      hasNewerInProject: true,
    });
    expect(unlocked.state.mode).toBe("idle");
  });

  it("keeps scrolling down from mid-thread past bottom in scrolling mode without pulling, then allows a fresh pull after silence", () => {
    let state = createInitialScrollSwitchGestureState();
    let now = 3000;

    state = recordTimelineNotAtBottom(state, now);
    now += 16;
    const midScroll = stepScrollSwitchWheel(state, {
      ...baseWheelInput,
      now,
      rawDy: 48,
      atBottom: false,
    });
    state = midScroll.state;
    expect(state.mode).toBe("scrolling");
    expect(midScroll.preventDefault).toBe(false);

    // Continues with heavy momentum after hitting bottom — stays in scrolling even past BOTTOM_LANDING_ABSORB_MS.
    for (let i = 0; i < 20; i++) {
      now += 32;
      const step = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDy: 40,
        atBottom: true,
      });
      state = step.state;
      expect(state.mode).toBe("scrolling");
      expect(step.preventDefault).toBe(false);
      expect(step.effect.kind).toBe("none");
    }

    // Even after hitting bottom, events closely after lastNotAtBottomAt are also absorbed if starting from idle.
    now += GESTURE_END_IDLE_MS + 10;
    const idleOut = stepScrollSwitchIdle(state, {
      now,
      stageWidth: 800,
      transitioning: false,
      hasNext: true,
      hasOlderInProject: true,
      hasNewerInProject: true,
    });
    state = idleOut.state;
    expect(state.mode).toBe("idle");

    state = recordTimelineNotAtBottom(state, now + 10);
    const freshAfterLanding = stepScrollSwitchWheel(state, {
      ...baseWheelInput,
      now: now + BOTTOM_LANDING_ABSORB_MS - 20,
      rawDy: 40,
      atBottom: true,
    });
    expect(freshAfterLanding.state.mode).toBe("scrolling");

    // After GESTURE_END_IDLE_MS of silence and past BOTTOM_LANDING_ABSORB_MS, a separate pull starts cleanly.
    const tFresh = now + BOTTOM_LANDING_ABSORB_MS + GESTURE_END_IDLE_MS + 50;
    const freshPull = stepScrollSwitchWheel(freshAfterLanding.state, {
      ...baseWheelInput,
      now: tFresh,
      rawDy: 40,
      atBottom: true,
    });
    expect(freshPull.state.mode).toBe("pulling");
    expect(freshPull.preventDefault).toBe(true);
    expect(freshPull.nextIdleTimerMs).toBe(WHEEL_VERTICAL_IDLE_MS);
  });

  it("commits at most once across a horizontal swipe and 30 decaying momentum events", () => {
    let state = createInitialScrollSwitchGestureState();
    let now = 4000;
    let commits = 0;

    // 4 active horizontal pushes: 4 * 68 = 272 >= immediate commit threshold (256 for width 800).
    for (let i = 0; i < 4; i++) {
      now += 16;
      const step = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDx: 68,
      });
      state = step.state;
      expect(step.preventDefault).toBe(true);
      if (step.effect.kind === "commit-horizontal") {
        expect(step.effect.direction).toBe("older");
        commits += 1;
      }
    }
    expect(commits).toBe(1);
    expect(state.mode).toBe("locked");

    for (let i = 0; i < 30; i++) {
      now += 16;
      const step = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDx: 55 * 0.87 ** i,
        transitioning: i < 6,
      });
      state = step.state;
      expect(step.preventDefault).toBe(true);
      expect(step.effect.kind).toBe("none");
      if (step.effect.kind === "commit-horizontal") commits += 1;
    }
    expect(commits).toBe(1);
    expect(state.mode).toBe("locked");
  });

  it("keeps a horizontal flick that started in a scrollable X ancestor from switching after hitting the inner edge", () => {
    let state = createInitialScrollSwitchGestureState();
    let now = 5000;

    const first = stepScrollSwitchWheel(state, {
      ...baseWheelInput,
      now,
      rawDx: 40,
      hasScrollableXAncestor: () => true,
    });
    state = first.state;
    expect(state.mode).toBe("scrolling");
    expect(first.preventDefault).toBe(false);

    // Subsequent events in the same gesture after reaching the edge still do not swipe.
    for (let i = 0; i < 8; i++) {
      now += 16;
      const next = stepScrollSwitchWheel(state, {
        ...baseWheelInput,
        now,
        rawDx: 65,
        hasScrollableXAncestor: () => false,
      });
      state = next.state;
      expect(state.mode).toBe("scrolling");
      expect(next.preventDefault).toBe(false);
      expect(next.effect.kind).toBe("none");
    }
  });

  it("commits gentle pulls past PULL_RELEASE_THRESHOLD on lift, momentum tail, or idle, and cancels when pulled back up", () => {
    // 1. Lift (0, 0) terminator
    let s1 = createInitialScrollSwitchGestureState();
    s1 = stepScrollSwitchWheel(s1, { ...baseWheelInput, now: 100, rawDy: 50 }).state;
    s1 = stepScrollSwitchWheel(s1, { ...baseWheelInput, now: 116, rawDy: 50 }).state;
    expect(s1.rawPull).toBe(100);
    expect(s1.rawPull).toBeGreaterThanOrEqual(PULL_RELEASE_THRESHOLD);
    expect(s1.rawPull).toBeLessThan(PULL_COMMIT_THRESHOLD);
    const lift = stepScrollSwitchWheel(s1, { ...baseWheelInput, now: 132, rawDx: 0, rawDy: 0 });
    expect(lift.effect).toEqual({ kind: "commit-pull" });
    expect(lift.state.mode).toBe("locked");

    // 2. Momentum tail detection after passing release threshold
    let s2 = createInitialScrollSwitchGestureState();
    s2 = stepScrollSwitchWheel(s2, { ...baseWheelInput, now: 100, rawDy: 52 }).state;
    let tailCommitted = false;
    for (const dy of [40, 34, 28.9, 24.565, 20.88]) {
      const step = stepScrollSwitchWheel(s2, { ...baseWheelInput, now: 116, rawDy: dy });
      s2 = step.state;
      if (step.effect.kind === "commit-pull") tailCommitted = true;
    }
    expect(tailCommitted).toBe(true);
    expect(s2.mode).toBe("locked");

    // 3. Idle release
    let s3 = createInitialScrollSwitchGestureState();
    s3 = stepScrollSwitchWheel(s3, { ...baseWheelInput, now: 100, rawDy: 50 }).state;
    s3 = stepScrollSwitchWheel(s3, { ...baseWheelInput, now: 116, rawDy: 50 }).state;
    const idleRelease = stepScrollSwitchIdle(s3, {
      now: 116 + WHEEL_VERTICAL_IDLE_MS,
      stageWidth: 800,
      transitioning: false,
      hasNext: true,
      hasOlderInProject: true,
      hasNewerInProject: true,
    });
    expect(idleRelease.effect).toEqual({ kind: "commit-pull" });
    expect(idleRelease.state.mode).toBe("locked");

    // 4. Horizontal swipe idle release vs under-threshold cancel
    let s4 = createInitialScrollSwitchGestureState();
    for (let i = 0; i < 3; i++) {
      const res = stepScrollSwitchWheel(s4, { ...baseWheelInput, now: 100 + i * 16, rawDx: 65 });
      s4 = res.state;
      expect(res.nextIdleTimerMs).toBe(WHEEL_HORIZONTAL_IDLE_MS);
    }
    const swipeRelease = stepScrollSwitchIdle(s4, {
      now: 132 + WHEEL_HORIZONTAL_IDLE_MS,
      stageWidth: 800,
      transitioning: false,
      hasNext: true,
      hasOlderInProject: true,
      hasNewerInProject: true,
    });
    expect(swipeRelease.effect).toEqual({ kind: "commit-horizontal", direction: "older" });
    expect(swipeRelease.state.mode).toBe("locked");

    // 5. Pulling back up to 0 cancels into scrolling
    let s5 = createInitialScrollSwitchGestureState();
    s5 = stepScrollSwitchWheel(s5, { ...baseWheelInput, now: 100, rawDy: 40 }).state;
    const cancelUp = stepScrollSwitchWheel(s5, { ...baseWheelInput, now: 116, rawDy: -50 });
    expect(cancelUp.effect).toEqual({ kind: "cancel-pull" });
    expect(cancelUp.state.mode).toBe("scrolling");
  });

  it("allows an intentional upward reading scroll after transition completes without allowing a switch in that gesture", () => {
    let state = createInitialScrollSwitchGestureState();
    let now = 6000;
    for (let i = 0; i < 4; i++) {
      now += 16;
      state = stepScrollSwitchWheel(state, { ...baseWheelInput, now, rawDy: 45 }).state;
    }
    expect(state.mode).toBe("locked");

    // User deliberately scrolls up in the newly opened thread (transitioning=false).
    now += 40;
    const scrollUp = stepScrollSwitchWheel(state, {
      ...baseWheelInput,
      now,
      rawDy: -24,
      atBottom: false,
      transitioning: false,
    });
    expect(scrollUp.preventDefault).toBe(false);
    expect(scrollUp.state.mode).toBe("scrolling");
    expect(scrollUp.effect.kind).toBe("none");

    // Reversing down immediately within the same scrolling gesture still cannot switch.
    now += 16;
    const backDown = stepScrollSwitchWheel(scrollUp.state, {
      ...baseWheelInput,
      now,
      rawDy: 50,
      atBottom: true,
      transitioning: false,
    });
    expect(backDown.state.mode).toBe("scrolling");
    expect(backDown.preventDefault).toBe(false);
    expect(backDown.effect.kind).toBe("none");
  });
});

describe("extractPeekPreviewMessages", () => {
  it("extracts up to the last 4 non-empty, non-workflow-script user/assistant messages", () => {
    const messages = [
      { id: MessageId.make("m1"), role: "system" as const, text: "sys" },
      { id: MessageId.make("m2"), role: "user" as const, text: "first" },
      { id: MessageId.make("m3"), role: "user" as const, text: "script", workflowScript: true },
      { id: MessageId.make("m4"), role: "assistant" as const, text: "   " },
      { id: MessageId.make("m5"), role: "assistant" as const, text: "second" },
      { id: MessageId.make("m6"), role: "user" as const, text: "third" },
      { id: MessageId.make("m7"), role: "assistant" as const, text: "fourth" },
      { id: MessageId.make("m8"), role: "user" as const, text: "fifth" },
    ];
    const projection = { messages } as unknown as OrchestrationV2ThreadProjection;
    expect(extractPeekPreviewMessages(projection)).toEqual([
      { id: "m5", role: "assistant", text: "second" },
      { id: "m6", role: "user", text: "third" },
      { id: "m7", role: "assistant", text: "fourth" },
      { id: "m8", role: "user", text: "fifth" },
    ]);
  });
});
