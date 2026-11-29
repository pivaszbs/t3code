import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, Text as RNText, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useNavigationThreadShells } from "../../state/entities";
import { useLaunchingThreads } from "../../state/use-pending-new-tasks";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import {
  resolveDraftWorkingThreadsLimit,
  selectDraftProjectWorkingThreads,
  type DraftProjectWorkingStatus,
  type ProjectScopeWorkingSummary,
} from "./draft-project-activity";
import { threadHasUnseenCompletion } from "./threadListV2";
import { useVisibleSecondClock } from "./use-visible-second-clock";

interface StatusVisual {
  readonly accessibilityLabel: string;
  readonly fallbackLabel: string;
  readonly icon: AppSymbolName;
  readonly textClassName: string;
  readonly iconTintClassName: string;
}

const DRAFT_PROJECT_WORKING_STATUS_VISUALS: Record<DraftProjectWorkingStatus, StatusVisual> = {
  connecting: {
    accessibilityLabel: msg("Connecting", { $context: "connection status" }),
    fallbackLabel: msg("Connecting", { $context: "connection status" }),
    icon: "wifi.slash",
    textClassName: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  reconnecting: {
    accessibilityLabel: msg("Reconnecting", { $context: "connection status" }),
    fallbackLabel: msg("Reconnecting", { $context: "connection status" }),
    icon: "wifi.slash",
    textClassName: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  offline: {
    accessibilityLabel: msg("Offline", { $context: "connection status" }),
    fallbackLabel: msg("Offline", { $context: "connection status" }),
    icon: "wifi.slash",
    textClassName: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  approval: {
    accessibilityLabel: msg("Needs approval", { $context: "thread status" }),
    fallbackLabel: msg("Approval", { $context: "thread status, waiting for approval" }),
    icon: "exclamationmark.shield",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  input: {
    accessibilityLabel: msg("Needs input", { $context: "thread status" }),
    fallbackLabel: msg("Input", { $context: "thread status, waiting for user input" }),
    icon: "questionmark.bubble",
    textClassName: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  request: {
    accessibilityLabel: msg("Request", { $context: "thread status, a guest request is waiting" }),
    fallbackLabel: msg("Request", { $context: "thread status, a guest request is waiting" }),
    icon: "person.crop.circle",
    textClassName: "text-adaptive-fuchsia-600-300",
    iconTintClassName: "accent-adaptive-fuchsia-600-300",
  },
  working: {
    accessibilityLabel: msg("Working", { $context: "thread status" }),
    fallbackLabel: msg("Working", { $context: "thread status" }),
    icon: "circle.dashed",
    textClassName: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  waiting: {
    accessibilityLabel: msg("Waiting", { $context: "thread status" }),
    fallbackLabel: msg("Waiting", { $context: "thread status" }),
    icon: "circle.dashed.inset.filled",
    textClassName: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  failed: {
    accessibilityLabel: msg("Failed", { $context: "thread status" }),
    fallbackLabel: msg("Failed", { $context: "thread status" }),
    icon: "exclamationmark.circle",
    textClassName: "text-danger-foreground",
    iconTintClassName: "accent-danger-foreground",
  },
  limited: {
    accessibilityLabel: msg("Limited", { $context: "thread status, usage limit reached" }),
    fallbackLabel: msg("Limited", { $context: "thread status, usage limit reached" }),
    icon: "exclamationmark.circle",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  ready: {
    accessibilityLabel: msg("Done", { $context: "thread status, turn finished" }),
    fallbackLabel: msg("Done", { $context: "thread status, turn finished" }),
    icon: "checkmark.circle",
    textClassName: "text-adaptive-emerald-700-300",
    iconTintClassName: "accent-adaptive-emerald-700-300",
  },
};

// DM Sans has no tabular figures, so a ticking timer in it reflows the row every second.
const TABULAR_DURATION_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: "700",
  fontVariant: ["tabular-nums"],
} as const;

function DraftWorkingDuration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
  readonly fallbackLabel: string;
  readonly className: string;
}) {
  const startedAtMs = Date.parse(props.startedAt ?? "");
  const hasStart = Number.isFinite(startedAtMs);
  const nowMs = useVisibleSecondClock(hasStart);
  return (
    <Text className={props.className} numberOfLines={1}>
      {hasStart ? (
        <RNText style={TABULAR_DURATION_STYLE}>
          {formatWorkingDurationLabel(toServerClock(props.environmentId, nowMs) - startedAtMs)}
        </RNText>
      ) : (
        props.fallbackLabel
      )}
    </Text>
  );
}

export function ProjectWorkingSummaryBadge(props: {
  readonly summary: ProjectScopeWorkingSummary;
}) {
  if (props.summary.status === "ready") {
    return (
      <View
        accessibilityElementsHidden
        className="flex-row items-center rounded-full bg-subtle px-2 py-0.5"
      >
        <Text className="text-xs font-t3-bold tabular-nums text-foreground-muted">
          {props.summary.count}
        </Text>
      </View>
    );
  }
  const visual = DRAFT_PROJECT_WORKING_STATUS_VISUALS[props.summary.status];
  return (
    <View
      accessibilityElementsHidden
      className="flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5"
    >
      <SymbolView
        name={visual.icon}
        size={11}
        tintColorClassName={visual.iconTintClassName}
        type="monochrome"
        weight="semibold"
      />
      <Text className={cn("text-xs font-t3-bold tabular-nums", visual.textClassName)}>
        {props.summary.count}
      </Text>
    </View>
  );
}

export function DraftProjectWorkingThreads(props: {
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly selectedEnvironmentId: EnvironmentId;
  readonly projectKey: string;
  readonly viewportHeight: number;
  readonly disabled?: boolean;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const threads = useNavigationThreadShells();
  const launchingThreads = useLaunchingThreads(threads);
  const { savedConnectionsById } = useSavedRemoteConnections();
  const nowMinuteMs = useNowMinuteMs();
  const workingThreads = selectDraftProjectWorkingThreads({
    threads: launchingThreads,
    projectRefs: props.projectRefs,
    now: new Date(nowMinuteMs).toISOString(),
  });
  const gt = useGT();
  const m = useMessages();
  const [expandedState, setExpandedState] = useState<{
    readonly projectKey: string;
    readonly expanded: boolean;
  }>({ projectKey: props.projectKey, expanded: false });

  if (workingThreads.length === 0) {
    return null;
  }

  const limit = resolveDraftWorkingThreadsLimit(props.viewportHeight);
  const expanded = expandedState.projectKey === props.projectKey && expandedState.expanded;
  const visibleThreads = expanded ? workingThreads : workingThreads.slice(0, limit);
  const hiddenCount = Math.max(0, workingThreads.length - visibleThreads.length);
  const canToggleOverflow = workingThreads.length > limit;

  return (
    <View className="mt-6 w-full max-w-[440px] px-5" testID="new-task-working-threads">
      <View className="mb-1.5 flex-row items-center justify-between px-1.5">
        <Text className="text-xs font-t3-medium text-foreground-muted">
          <T>Active threads</T>
        </Text>
        {workingThreads.length > 1 ? (
          <Text className="text-xs tabular-nums text-foreground-tertiary">
            {workingThreads.length}
          </Text>
        ) : null}
      </View>

      <View
        className={cn(
          "overflow-hidden border border-border-subtle bg-grouped-card",
          Platform.OS === "android" ? "rounded-[24px]" : "rounded-[20px]",
        )}
      >
        {visibleThreads.map(({ thread, status }, index) => {
          const visual = DRAFT_PROJECT_WORKING_STATUS_VISUALS[status];
          const unseenCompletion = status === "ready" && threadHasUnseenCompletion(thread);
          const crossEnvLabel =
            thread.environmentId !== props.selectedEnvironmentId
              ? (savedConnectionsById[thread.environmentId]?.environmentLabel ?? null)
              : null;
          const secondaryParts = [thread.branch, crossEnvLabel].filter((part): part is string =>
            Boolean(part),
          );
          const accessibilityLabel = [
            thread.title,
            status === "ready" && !unseenCompletion
              ? gt("Active", { $context: "thread status, still open" })
              : m(visual.accessibilityLabel),
            ...secondaryParts,
          ].join(", ");

          return (
            <RowPressable
              key={scopedThreadKey(thread.environmentId, thread.id)}
              accessibilityHint={gt("Opens this thread")}
              accessibilityLabel={accessibilityLabel}
              accessibilityRole="button"
              className={cn(
                "flex-row items-center gap-3 bg-grouped-card px-3.5 py-2.5 active:bg-subtle",
                index > 0 && "border-t border-border-subtle",
                props.disabled && "opacity-45",
              )}
              disabled={props.disabled}
              interactionClassName="bg-row-hover"
              onPress={() => props.onOpenThread(thread)}
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                  {thread.title}
                </Text>
                {secondaryParts.length > 0 ? (
                  <View className="flex-row items-center gap-1">
                    {thread.branch ? (
                      <SymbolView
                        name="arrow.triangle.branch"
                        size={10}
                        tintColorClassName="accent-icon-subtle"
                        type="monochrome"
                      />
                    ) : null}
                    <Text
                      className="min-w-0 flex-1 text-xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {secondaryParts.join(" · ")}
                    </Text>
                  </View>
                ) : null}
              </View>

              <View className="shrink-0 flex-row items-center gap-1.5">
                {status === "ready" && !unseenCompletion ? (
                  <Text className="text-xs tabular-nums text-foreground-muted">
                    <RelativeTime timestamp={thread.latestRun?.completedAt ?? thread.updatedAt} />
                  </Text>
                ) : (
                  <View className="flex-row items-center gap-1">
                    <SymbolView
                      name={visual.icon}
                      size={12}
                      tintColorClassName={visual.iconTintClassName}
                      type="monochrome"
                      weight="semibold"
                    />
                    {status === "working" || status === "waiting" ? (
                      <DraftWorkingDuration
                        className={cn("text-xs font-t3-bold", visual.textClassName)}
                        environmentId={thread.environmentId}
                        fallbackLabel={m(visual.fallbackLabel)}
                        startedAt={
                          status === "working"
                            ? resolveThreadWorkingStartedAt(thread)
                            : (thread.latestRun?.completedAt ?? thread.runtime?.updatedAt ?? null)
                        }
                      />
                    ) : (
                      <Text className={cn("text-xs font-t3-bold", visual.textClassName)}>
                        {m(visual.fallbackLabel)}
                      </Text>
                    )}
                  </View>
                )}
                <SymbolView
                  name="chevron.right"
                  size={11}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              </View>
            </RowPressable>
          );
        })}

        {canToggleOverflow ? (
          <Pressable
            accessibilityRole="button"
            className="items-center border-t border-border-subtle px-3.5 py-2.5 active:opacity-65"
            disabled={props.disabled}
            onPress={() =>
              setExpandedState({
                projectKey: props.projectKey,
                expanded: !expanded,
              })
            }
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {expanded ? gt("Show fewer") : gt("+{count} more", { count: hiddenCount })}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
