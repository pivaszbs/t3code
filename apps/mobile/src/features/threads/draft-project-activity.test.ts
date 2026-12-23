import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import {
  resolveDraftProjectWorkingStatus,
  resolveDraftWorkingThreadsLimit,
  selectDraftProjectWorkingThreads,
  summarizeWorkingThreadsByScope,
  TALL_DRAFT_VIEWPORT_HEIGHT,
} from "./draft-project-activity";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const otherProject = ProjectId.make("project-other");
const NOW = "2026-06-01T12:00:00.000Z";

function makeWorkingThread(
  id: string,
  overrides: Parameters<typeof makeThreadShellFixture>[0] = {},
) {
  const runId = RunId.make(`run-${id}`);
  return makeThreadShellFixture({
    environmentId: envA,
    projectId: projectA,
    id: ThreadId.make(id),
    title: `Thread ${id}`,
    runtime: {
      status: "running",
      activeRunId: runId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: null,
      updatedAt: "2026-06-01T10:00:00.000Z",
    },
    latestRun: {
      runId,
      status: "running",
      requestedAt: "2026-06-01T10:00:00.000Z",
      startedAt: "2026-06-01T10:00:00.000Z",
      completedAt: null,
      assistantMessageId: null,
    },
    ...overrides,
  });
}

describe("resolveDraftProjectWorkingStatus", () => {
  it("includes unsettled approval, input, request, working, waiting, failed, limited, and ready threads", () => {
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("approval", { hasPendingApprovals: true }),
        { now: NOW },
      ),
    ).toBe("approval");
    expect(
      resolveDraftProjectWorkingStatus(makeWorkingThread("input", { hasPendingUserInput: true }), {
        now: NOW,
      }),
    ).toBe("input");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("request", {
          pendingGuestMessageCount: 1,
          runtime: null,
          latestRun: null,
        }),
        { now: NOW },
      ),
    ).toBe("request");
    expect(resolveDraftProjectWorkingStatus(makeWorkingThread("working"), { now: NOW })).toBe(
      "working",
    );
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("blocked-wait", { blockedOnThreadWait: true }),
        { now: NOW },
      ),
    ).toBe("waiting");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("idle-wait", {
          runtime: {
            status: "idle",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: null,
            lastError: null,
            updatedAt: "2026-06-01T10:00:00.000Z",
          },
          latestRun: {
            runId: RunId.make("run-idle-wait"),
            status: "completed",
            requestedAt: "2026-06-01T10:00:00.000Z",
            startedAt: "2026-06-01T10:00:00.000Z",
            completedAt: "2026-06-01T10:01:00.000Z",
            assistantMessageId: null,
          },
        }),
        { now: NOW },
      ),
    ).toBe("waiting");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("failed", {
          runtime: {
            status: "failed",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: null,
            lastError: "boom",
            updatedAt: "2026-06-01T10:00:00.000Z",
          },
          latestRun: {
            runId: RunId.make("run-failed"),
            status: "failed",
            requestedAt: "2026-06-01T10:00:00.000Z",
            startedAt: "2026-06-01T10:00:00.000Z",
            completedAt: "2026-06-01T10:01:00.000Z",
            assistantMessageId: null,
          },
        }),
        { now: NOW },
      ),
    ).toBe("failed");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("limited", {
          runtime: {
            status: "failed",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: null,
            lastError: "limit",
            lastErrorClass: "usage_limit",
            updatedAt: "2026-06-01T10:00:00.000Z",
          },
        }),
        { now: NOW },
      ),
    ).toBe("limited");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("ready", { runtime: null, latestRun: null }),
        { now: NOW },
      ),
    ).toBe("ready");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("unsettled-plan", {
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          runtime: {
            status: "idle",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: null,
            lastError: null,
            updatedAt: "2026-06-01T10:00:00.000Z",
          },
          latestRun: {
            runId: RunId.make("run-unsettled-plan"),
            status: "completed",
            requestedAt: "2026-06-01T10:00:00.000Z",
            startedAt: "2026-06-01T10:00:00.000Z",
            completedAt: "2026-06-01T10:01:00.000Z",
            assistantMessageId: null,
          },
        }),
        { now: NOW },
      ),
    ).toBe("ready");
  });

  it("excludes settled, actively snoozed, archived, deleted, and subagent threads, while waking raised/expired snoozes", () => {
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("archived", { archivedAt: "2026-06-01T11:00:00.000Z" }),
        { now: NOW },
      ),
    ).toBeNull();
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("deleted", { deletedAt: "2026-06-01T11:00:00.000Z" }),
        { now: NOW },
      ),
    ).toBeNull();
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("settled", {
          runtime: null,
          latestRun: null,
          settledOverride: "settled",
        }),
        { now: NOW },
      ),
    ).toBeNull();
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("snoozed-active", {
          runtime: null,
          latestRun: null,
          snoozedAt: "2026-06-01T11:00:00.000Z",
          snoozedUntil: "2026-06-01T14:00:00.000Z",
        }),
        { now: NOW },
      ),
    ).toBeNull();
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("snoozed-expired", {
          runtime: null,
          latestRun: null,
          snoozedAt: "2026-06-01T09:00:00.000Z",
          snoozedUntil: "2026-06-01T11:00:00.000Z",
        }),
        { now: NOW },
      ),
    ).toBe("ready");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("snoozed-raised", {
          hasPendingApprovals: true,
          snoozedAt: "2026-06-01T11:00:00.000Z",
          snoozedUntil: "2026-06-01T14:00:00.000Z",
        }),
        { now: NOW },
      ),
    ).toBe("approval");
    expect(
      resolveDraftProjectWorkingStatus(
        makeWorkingThread("subagent", {
          lineage: {
            rootThreadId: ThreadId.make("root"),
            parentThreadId: ThreadId.make("root"),
            relationshipToParent: "subagent",
          },
        }),
        { now: NOW },
      ),
    ).toBeNull();
  });
});

describe("selectDraftProjectWorkingThreads", () => {
  it("filters by grouped projectRefs and orders approval > input > request > working > waiting > failed > limited > ready, pinned, newest, id", () => {
    const readyNew = makeWorkingThread("ready-new", {
      runtime: null,
      latestRun: null,
      updatedAt: "2026-06-01T12:00:00.000Z",
    });
    const failed = makeWorkingThread("failed", {
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: "boom",
        updatedAt: "2026-06-01T11:30:00.000Z",
      },
      latestRun: null,
    });
    const limited = makeWorkingThread("limited", {
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: "limit",
        lastErrorClass: "usage_limit",
        updatedAt: "2026-06-01T11:35:00.000Z",
      },
      latestRun: null,
    });
    const request = makeWorkingThread("request", {
      pendingGuestMessageCount: 1,
      runtime: null,
      latestRun: null,
      updatedAt: "2026-06-01T06:30:00.000Z",
    });
    const waitingNew = makeWorkingThread("waiting-new", {
      blockedOnThreadWait: true,
      latestUserAuthoredMessageAt: "2026-06-01T12:00:00.000Z",
    });
    const workingOld = makeWorkingThread("working-old", {
      environmentId: envB,
      projectId: projectB,
      latestUserAuthoredMessageAt: "2026-06-01T08:00:00.000Z",
    });
    const workingPinned = makeWorkingThread("working-pinned", {
      pinnedAt: "2026-06-01T07:00:00.000Z",
      latestUserAuthoredMessageAt: "2026-06-01T07:00:00.000Z",
    });
    const workingNew = makeWorkingThread("working-new", {
      latestUserAuthoredMessageAt: "2026-06-01T11:00:00.000Z",
    });
    const workingTieA = makeWorkingThread("working-a", {
      latestUserAuthoredMessageAt: "2026-06-01T09:00:00.000Z",
    });
    const workingTieB = makeWorkingThread("working-b", {
      latestUserAuthoredMessageAt: "2026-06-01T09:00:00.000Z",
    });
    const input = makeWorkingThread("input", {
      hasPendingUserInput: true,
      latestUserAuthoredMessageAt: "2026-06-01T06:00:00.000Z",
    });
    const approval = makeWorkingThread("approval", {
      hasPendingApprovals: true,
      latestUserAuthoredMessageAt: "2026-06-01T05:00:00.000Z",
    });
    const settled = makeWorkingThread("settled", {
      runtime: null,
      latestRun: null,
      settledOverride: "settled",
    });
    const unrelated = makeWorkingThread("unrelated", {
      projectId: otherProject,
      hasPendingApprovals: true,
    });

    const selected = selectDraftProjectWorkingThreads({
      threads: [
        readyNew,
        limited,
        failed,
        request,
        waitingNew,
        workingOld,
        workingTieB,
        workingTieA,
        workingNew,
        workingPinned,
        input,
        approval,
        settled,
        unrelated,
      ],
      projectRefs: [
        { environmentId: envA, projectId: projectA },
        { environmentId: envB, projectId: projectB },
      ],
      now: NOW,
    });

    expect(selected.map((entry) => [entry.thread.id, entry.status])).toEqual([
      ["approval", "approval"],
      ["input", "input"],
      ["request", "request"],
      ["working-pinned", "working"],
      ["working-new", "working"],
      ["working-a", "working"],
      ["working-b", "working"],
      ["working-old", "working"],
      ["waiting-new", "waiting"],
      ["failed", "failed"],
      ["limited", "limited"],
      ["ready-new", "ready"],
    ]);
  });
});

describe("resolveDraftWorkingThreadsLimit", () => {
  it("shows 3 threads below the tall viewport threshold and 4 at or above it", () => {
    expect(resolveDraftWorkingThreadsLimit(TALL_DRAFT_VIEWPORT_HEIGHT - 1)).toBe(3);
    expect(resolveDraftWorkingThreadsLimit(TALL_DRAFT_VIEWPORT_HEIGHT)).toBe(4);
    expect(resolveDraftWorkingThreadsLimit(900)).toBe(4);
  });
});

describe("summarizeWorkingThreadsByScope", () => {
  it("counts unsettled threads per scope and picks the highest-priority status", () => {
    const scopes = [
      {
        key: "repo-1",
        projectRefs: [
          { environmentId: envA, projectId: projectA },
          { environmentId: envB, projectId: projectB },
        ],
      },
      {
        key: "repo-2",
        projectRefs: [{ environmentId: envA, projectId: otherProject }],
      },
    ];

    const summary = summarizeWorkingThreadsByScope(
      [
        makeWorkingThread("w1"),
        makeWorkingThread("w2", {
          environmentId: envB,
          projectId: projectB,
          hasPendingUserInput: true,
        }),
        makeWorkingThread("settled", { settledOverride: "settled" }),
        makeWorkingThread("other-ready", {
          projectId: otherProject,
          runtime: null,
          latestRun: null,
        }),
      ],
      scopes,
      { now: NOW },
    );

    expect(summary.get("repo-1")).toEqual({ count: 2, status: "input" });
    expect(summary.get("repo-2")).toEqual({ count: 1, status: "ready" });
  });
});
