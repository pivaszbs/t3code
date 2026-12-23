import {
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";

import { scopedProjectKey } from "../../lib/scopedEntities";
import type { HomeProjectScope } from "../home/homeThreadList";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";

export type DraftProjectWorkingStatus = ThreadListStatus;

export interface DraftProjectWorkingThread {
  readonly thread: EnvironmentThreadShell;
  readonly status: DraftProjectWorkingStatus;
}

export interface ProjectScopeWorkingSummary {
  readonly count: number;
  readonly status: DraftProjectWorkingStatus;
}

export const TALL_DRAFT_VIEWPORT_HEIGHT = 740;

const STATUS_PRIORITY: Record<DraftProjectWorkingStatus, number> = {
  approval: 0,
  input: 1,
  action: 2,
  request: 3,
  preparing: 4,
  working: 5,
  waiting: 6,
  failed: 7,
  limited: 8,
  ready: 9,
  // An unreachable environment says nothing about the thread's own work, so it ranks last.
  connecting: 10,
  reconnecting: 11,
  offline: 12,
};

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function activityTimestampMs(thread: EnvironmentThreadShell): number {
  return Math.max(
    parseMs(thread.unsettledAt),
    parseMs(thread.latestRun?.completedAt),
    parseMs(thread.latestUserAuthoredMessageAt ?? thread.latestRun?.requestedAt),
    parseMs(resolveThreadWorkingStartedAt(thread)),
    parseMs(thread.updatedAt),
    parseMs(thread.createdAt),
  );
}

export function resolveDraftProjectWorkingStatus(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): DraftProjectWorkingStatus | null {
  if (
    thread.archivedAt !== null ||
    thread.deletedAt != null ||
    !isListedThreadLineage(thread.lineage) ||
    thread.settledOverride === "settled" ||
    effectiveSnoozed(thread, { now: options.now })
  ) {
    return null;
  }
  const status = resolveThreadListStatus(thread);
  if ((status === "working" || status === "waiting") && !isThreadWorking(thread)) {
    return "ready";
  }
  return status;
}

export function selectDraftProjectWorkingThreads(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly now: string;
}): ReadonlyArray<DraftProjectWorkingThread> {
  if (input.projectRefs.length === 0) return [];
  const projectKeys = new Set(
    input.projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)),
  );
  const matches: DraftProjectWorkingThread[] = [];
  for (const thread of input.threads) {
    if (!projectKeys.has(scopedProjectKey(thread.environmentId, thread.projectId))) {
      continue;
    }
    const status = resolveDraftProjectWorkingStatus(thread, { now: input.now });
    if (status === null) {
      continue;
    }
    matches.push({ thread, status });
  }
  return matches.sort(
    (left, right) =>
      STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status] ||
      (right.thread.pinnedAt != null ? 1 : 0) - (left.thread.pinnedAt != null ? 1 : 0) ||
      activityTimestampMs(right.thread) - activityTimestampMs(left.thread) ||
      left.thread.id.localeCompare(right.thread.id) ||
      left.thread.environmentId.localeCompare(right.thread.environmentId),
  );
}

export function resolveDraftWorkingThreadsLimit(viewportHeight: number): number {
  return viewportHeight >= TALL_DRAFT_VIEWPORT_HEIGHT ? 4 : 3;
}

export function summarizeWorkingThreadsByScope(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  scopes: ReadonlyArray<Pick<HomeProjectScope, "key" | "projectRefs">>,
  options: { readonly now: string },
): ReadonlyMap<string, ProjectScopeWorkingSummary> {
  const scopeKeysByProjectKey = new Map<string, Set<string>>();
  for (const scope of scopes) {
    for (const ref of scope.projectRefs) {
      const projectKey = scopedProjectKey(ref.environmentId, ref.projectId);
      const existing = scopeKeysByProjectKey.get(projectKey);
      if (existing) {
        existing.add(scope.key);
      } else {
        scopeKeysByProjectKey.set(projectKey, new Set([scope.key]));
      }
    }
  }

  const summaries = new Map<string, { count: number; status: DraftProjectWorkingStatus }>();
  for (const thread of threads) {
    const scopeKeys = scopeKeysByProjectKey.get(
      scopedProjectKey(thread.environmentId, thread.projectId),
    );
    if (!scopeKeys) continue;
    const status = resolveDraftProjectWorkingStatus(thread, { now: options.now });
    if (status === null) continue;
    for (const scopeKey of scopeKeys) {
      const current = summaries.get(scopeKey);
      if (!current) {
        summaries.set(scopeKey, { count: 1, status });
      } else {
        current.count += 1;
        if (STATUS_PRIORITY[status] < STATUS_PRIORITY[current.status]) {
          current.status = status;
        }
      }
    }
  }
  return summaries;
}
