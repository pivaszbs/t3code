// PROTOTYPE: Telegram-style "keep pulling past the end to open the next thread",
// plus left/right swipes between threads of the same project.
import { useThreadListNow } from "./use-thread-list-now";
import { useGT } from "gt-react-native";

import { I18nProvider } from "../../i18n/I18nProvider";
import * as Option from "effect/Option";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { useNavigation, useRoute } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import {
  createContext,
  memo,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  makeMutable,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { environmentThreads, startOpeningEnvironmentThread } from "../../state/threads";

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("mobile-pull-to-next-thread:empty"),
);

function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  return AsyncResult.getOrElse(
    result,
    () => EMPTY_ENVIRONMENT_THREAD_STATE,
  ) as EnvironmentThreadState;
}

/** Points the feed is dragged past its end; ThreadFeed writes it from iOS bounce scroll events. */
export const threadFeedOverscroll = makeMutable(0);

const RELEASE_DISTANCE = 84;
const SPRING = { damping: 32, stiffness: 420, mass: 0.6 } as const;
const MAX_PRELOAD_THREADS = 8;
const REVEAL_FALLBACK_MS = 450;

interface NextThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly projectTitle: string;
  readonly unread: boolean;
}

interface PullToNextState {
  readonly enabled: boolean;
  readonly next: NextThread | null;
}

interface PullToNextActions {
  readonly release: (overscroll: number) => void;
  readonly notifyReady: (threadKey: string) => void;
}

const PullToNextStateContext = createContext<PullToNextState | null>(null);
const PullToNextActionsContext = createContext<PullToNextActions | null>(null);

function ms(iso: string | null | undefined) {
  return iso ? Date.parse(iso) || 0 : 0;
}

function useNeighbourThreads(): {
  readonly next: NextThread | null;
  readonly olderInProject: NextThread | null;
  readonly newerInProject: NextThread | null;
  readonly preloadTargets: ReadonlyArray<NextThread>;
} {
  const route = useRoute();
  const params = (route.params ?? {}) as { environmentId?: string; threadId?: string };
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const now = useThreadListNow(shells);
  const threads = [...shells]
    .filter(
      (t) =>
        t.archivedAt === null &&
        t.settledOverride !== "settled" &&
        !effectiveSnoozed(t, { now }) &&
        !isProviderNativeSubagentThread(t.source),
    )
    .sort(
      (a, b) => ms(b.latestUserMessageAt ?? b.updatedAt) - ms(a.latestUserMessageAt ?? a.updatedAt),
    );
  const index = threads.findIndex(
    (t) => String(t.id) === params.threadId && String(t.environmentId) === params.environmentId,
  );
  const current = threads[index];
  if (current === undefined) {
    return { next: null, olderInProject: null, newerInProject: null, preloadTargets: [] };
  }
  const toNext = (t: (typeof threads)[number] | undefined, unread = false): NextThread | null =>
    t === undefined
      ? null
      : {
          environmentId: String(t.environmentId),
          threadId: String(t.id),
          title: t.title,
          projectTitle:
            projects.find((p) => p.environmentId === t.environmentId && p.id === t.projectId)
              ?.title ?? "",
          unread,
        };
  const others = [...threads.slice(index + 1), ...threads.slice(0, index)];
  const inProject = threads.filter(
    (t) => t.environmentId === current.environmentId && t.projectId === current.projectId,
  );
  const projectIndex = inProject.indexOf(current);
  const next = toNext(others[0]);
  const olderInProject = toNext(inProject[projectIndex + 1]);
  const newerInProject = toNext(inProject[projectIndex - 1]);
  const preloadCandidates = [
    olderInProject,
    newerInProject,
    next,
    toNext(inProject[projectIndex + 2]),
    toNext(inProject[projectIndex - 2]),
    ...others.slice(1).map((t) => toNext(t)),
  ];
  const seenKeys = new Set<string>();
  const preloadTargets: NextThread[] = [];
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

/**
 * Keeps the open threads a swipe or pull can reach mounted in the registry without tearing
 * down unchanged subscriptions when switching between threads.
 */
function usePreloadThreads(targets: ReadonlyArray<NextThread | null>) {
  const keys = targets
    .flatMap((target) => (target ? [`${target.environmentId}\n${target.threadId}`] : []))
    .filter((key, index, all) => all.indexOf(key) === index)
    .join("\t");
  const mountedRef = useRef<Map<string, () => void>>(new Map());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- diffs mounted neighbour thread atoms in the app registry so unchanged preloads stay active across switches
  useEffect(() => {
    const nextKeys = new Set(keys.length === 0 ? [] : keys.split("\t"));
    for (const [key, release] of mountedRef.current) {
      if (!nextKeys.has(key)) {
        release();
        mountedRef.current.delete(key);
      }
    }
    for (const key of nextKeys) {
      if (mountedRef.current.has(key)) continue;
      const [environmentId = "", threadId = ""] = key.split("\n");
      mountedRef.current.set(
        key,
        appAtomRegistry.mount(
          environmentThreads.stateAtom(EnvironmentId.make(environmentId), ThreadId.make(threadId)),
        ),
      );
    }
  }, [keys]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases all preloaded thread mounts when the host unmounts
  useEffect(
    () => () => {
      for (const release of mountedRef.current.values()) release();
      mountedRef.current.clear();
    },
    [],
  );
}

const createPan = () => Gesture.Pan();
const EDGE_BACK_GESTURE_WIDTH = 28;
const SWIPE_COMMIT_FRACTION = 0.3;
const SWIPE_COMMIT_VELOCITY = 800;

type ActiveTransition =
  | {
      readonly kind: "older" | "newer";
      readonly target: NextThread;
      readonly targetKey: string;
      slideDone: boolean;
      ready: boolean;
      fallbackTimer: ReturnType<typeof setTimeout> | null;
    }
  | {
      readonly kind: "pull";
      readonly target: NextThread;
      readonly targetKey: string;
      fadeDone: boolean;
      ready: boolean;
      fallbackTimer: ReturnType<typeof setTimeout> | null;
    };

export function ThreadPullToNextProvider(props: { readonly children: ReactNode }) {
  const route = useRoute();
  const params = (route.params ?? {}) as { draft?: unknown; inspector?: unknown };
  const enabled = route.name === "Thread" && params.draft === undefined && !params.inspector;
  const navigation = useNavigation();
  const dimensions = useWindowDimensions();
  const widthSV = useSharedValue(dimensions.width);
  const transitioning = useSharedValue(false);
  const { next, olderInProject, newerInProject, preloadTargets } = useNeighbourThreads();
  usePreloadThreads(enabled ? preloadTargets : []);
  const enterY = useSharedValue(0);
  const enterOpacity = useSharedValue(1);
  const tx = useSharedValue(0);
  const hasOlder = olderInProject !== null;
  const hasNewer = newerInProject !== null;
  const hasOlderSV = useSharedValue(hasOlder);
  const hasNewerSV = useSharedValue(hasNewer);

  const [pinnedPeek, setPinnedPeek] = useState<{
    readonly target: NextThread;
    readonly side: "left" | "right";
  } | null>(null);

  const activeTransitionRef = useRef<ActiveTransition | null>(null);
  const clearPinnedPeekRafRef = useRef<number | null>(null);
  const latestRef = useRef({ enabled, next, olderInProject, newerInProject });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes latest targets and window width for gesture worklets and transition callbacks
  useLayoutEffect(() => {
    hasOlderSV.set(hasOlder);
    hasNewerSV.set(hasNewer);
    if (dimensions.width > 0 && widthSV.get() <= 0) {
      widthSV.set(dimensions.width);
    }
    latestRef.current = { enabled, next, olderInProject, newerInProject };
  });

  const cancelClearPinnedPeek = useCallback(() => {
    if (clearPinnedPeekRafRef.current !== null) {
      cancelAnimationFrame(clearPinnedPeekRafRef.current);
      clearPinnedPeekRafRef.current = null;
    }
  }, []);

  const scheduleClearPinnedPeek = useCallback(() => {
    cancelClearPinnedPeek();
    clearPinnedPeekRafRef.current = requestAnimationFrame(() => {
      clearPinnedPeekRafRef.current = requestAnimationFrame(() => {
        clearPinnedPeekRafRef.current = null;
        if (activeTransitionRef.current === null) {
          setPinnedPeek(null);
        }
      });
    });
  }, [cancelClearPinnedPeek]);

  const clearStalePinnedPeek = useCallback(() => {
    if (activeTransitionRef.current === null) {
      cancelClearPinnedPeek();
      setPinnedPeek((current) => (current === null ? null : null));
    }
  }, [cancelClearPinnedPeek]);

  const clearActiveTransition = useCallback(() => {
    const current = activeTransitionRef.current;
    if (current?.fallbackTimer !== null && current?.fallbackTimer !== undefined) {
      clearTimeout(current.fallbackTimer);
    }
    activeTransitionRef.current = null;
  }, []);

  const finishSwipeTransition = useCallback(
    (transition: Extract<ActiveTransition, { readonly kind: "older" | "newer" }>) => {
      if (activeTransitionRef.current !== transition) return;
      if (transition.fallbackTimer !== null) {
        clearTimeout(transition.fallbackTimer);
        transition.fallbackTimer = null;
      }
      activeTransitionRef.current = null;
      tx.set(0);
      transitioning.set(false);
      scheduleClearPinnedPeek();
    },
    [tx, transitioning, scheduleClearPinnedPeek],
  );

  const finishPullTransition = useCallback(
    (transition: Extract<ActiveTransition, { readonly kind: "pull" }>) => {
      if (activeTransitionRef.current !== transition) return;
      if (transition.fallbackTimer !== null) {
        clearTimeout(transition.fallbackTimer);
        transition.fallbackTimer = null;
      }
      activeTransitionRef.current = null;
      transitioning.set(false);
      enterY.set(120);
      enterY.set(withSpring(0, SPRING));
      enterOpacity.set(withTiming(1, { duration: 120 }));
    },
    [transitioning, enterY, enterOpacity],
  );

  const beginSwipeTransition = useCallback(
    (direction: "older" | "newer") => {
      const { olderInProject: older, newerInProject: newer } = latestRef.current;
      const target = direction === "older" ? older : newer;
      if (target === null) {
        clearActiveTransition();
        cancelClearPinnedPeek();
        setPinnedPeek(null);
        transitioning.set(false);
        tx.set(withSpring(0, SPRING));
        return;
      }
      clearActiveTransition();
      cancelClearPinnedPeek();
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const envId = EnvironmentId.make(target.environmentId);
      const threadId = ThreadId.make(target.threadId);
      startOpeningEnvironmentThread(envId, threadId);
      const transition: Extract<ActiveTransition, { readonly kind: "older" | "newer" }> = {
        kind: direction,
        target,
        targetKey: scopedThreadKey(envId, threadId),
        slideDone: false,
        ready: false,
        fallbackTimer: null,
      };
      activeTransitionRef.current = transition;
      setPinnedPeek({ target, side: direction === "older" ? "right" : "left" });
    },
    [clearActiveTransition, cancelClearPinnedPeek, transitioning, tx],
  );

  const onSwipeSlideDone = useCallback(
    (direction: "older" | "newer", finished: boolean) => {
      const transition = activeTransitionRef.current;
      if (transition === null || transition.kind !== direction) return;
      if (!finished) {
        clearActiveTransition();
        setPinnedPeek(null);
        transitioning.set(false);
        tx.set(withSpring(0, SPRING));
        return;
      }
      transition.slideDone = true;
      navigation.setParams({
        environmentId: transition.target.environmentId,
        threadId: transition.target.threadId,
      } as never);
      if (transition.ready) {
        finishSwipeTransition(transition);
        return;
      }
      transition.fallbackTimer = setTimeout(() => {
        finishSwipeTransition(transition);
      }, REVEAL_FALLBACK_MS);
    },
    [clearActiveTransition, finishSwipeTransition, navigation, transitioning, tx],
  );

  const onPullFadeOutDone = useCallback(
    (finished: boolean) => {
      const transition = activeTransitionRef.current;
      if (transition === null || transition.kind !== "pull") return;
      if (!finished) {
        clearActiveTransition();
        transitioning.set(false);
        enterOpacity.set(withTiming(1, { duration: 100 }));
        return;
      }
      transition.fadeDone = true;
      if (transition.ready) {
        finishPullTransition(transition);
      }
    },
    [clearActiveTransition, enterOpacity, finishPullTransition, transitioning],
  );

  const release = useCallback(
    (overscroll: number) => {
      const { enabled: isEnabled, next: nextTarget } = latestRef.current;
      if (
        !isEnabled ||
        transitioning.get() ||
        nextTarget === null ||
        overscroll < RELEASE_DISTANCE
      ) {
        return;
      }
      clearActiveTransition();
      cancelClearPinnedPeek();
      setPinnedPeek(null);
      transitioning.set(true);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      threadFeedOverscroll.set(0);
      const envId = EnvironmentId.make(nextTarget.environmentId);
      const threadId = ThreadId.make(nextTarget.threadId);
      startOpeningEnvironmentThread(envId, threadId);
      const transition: Extract<ActiveTransition, { readonly kind: "pull" }> = {
        kind: "pull",
        target: nextTarget,
        targetKey: scopedThreadKey(envId, threadId),
        fadeDone: false,
        ready: false,
        fallbackTimer: null,
      };
      transition.fallbackTimer = setTimeout(() => {
        finishPullTransition(transition);
      }, REVEAL_FALLBACK_MS);
      activeTransitionRef.current = transition;
      enterOpacity.set(
        withTiming(0, { duration: 80 }, (finished) => {
          runOnJS(onPullFadeOutDone)(finished ?? false);
        }),
      );
      navigation.setParams({
        environmentId: nextTarget.environmentId,
        threadId: nextTarget.threadId,
      } as never);
    },
    [
      clearActiveTransition,
      cancelClearPinnedPeek,
      transitioning,
      enterOpacity,
      onPullFadeOutDone,
      finishPullTransition,
      navigation,
    ],
  );

  const notifyReady = useCallback(
    (threadKey: string) => {
      const transition = activeTransitionRef.current;
      if (transition === null || transition.targetKey !== threadKey) return;
      transition.ready = true;
      if (transition.kind === "pull") {
        if (transition.fadeDone) finishPullTransition(transition);
      } else if (transition.slideDone) {
        finishSwipeTransition(transition);
      }
    },
    [finishPullTransition, finishSwipeTransition],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets transition state if swipe/pull is disabled
  useEffect(() => {
    if (enabled) return;
    clearActiveTransition();
    cancelClearPinnedPeek();
    transitioning.set(false);
    tx.set(0);
    enterY.set(0);
    enterOpacity.set(1);
  }, [
    enabled,
    clearActiveTransition,
    cancelClearPinnedPeek,
    transitioning,
    tx,
    enterY,
    enterOpacity,
  ]);
  if (!enabled && pinnedPeek !== null) {
    setPinnedPeek(null);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up pending timers and animation frames when the host unmounts
  useEffect(
    () => () => {
      clearActiveTransition();
      cancelClearPinnedPeek();
    },
    [clearActiveTransition, cancelClearPinnedPeek],
  );

  const handlePanStart = useEffectEvent(() => clearStalePinnedPeek());
  const handleBeginSwipe = useEffectEvent((direction: "older" | "newer") =>
    beginSwipeTransition(direction),
  );
  const handleSwipeSlideDone = useEffectEvent((direction: "older" | "newer", finished: boolean) =>
    onSwipeSlideDone(direction, finished),
  );

  // Horizontal-only pan: activeOffsetX claims sideways drags, failOffsetY hands vertical ones to the feed.
  const pan = createPan()
    .enabled(enabled && (hasOlder || hasNewer))
    .activeOffsetX([-18, 18])
    .failOffsetY([-14, 14])
    .onTouchesDown((event, manager) => {
      const touch = event.allTouches[0];
      // Leave the screen edge to the native back swipe.
      if (touch !== undefined && touch.absoluteX < EDGE_BACK_GESTURE_WIDTH) manager.fail();
    })
    .onStart(() => {
      if (!transitioning.get()) runOnJS(handlePanStart)();
    })
    .onUpdate((event) => {
      if (transitioning.get()) return;
      const w = widthSV.get();
      const dx = event.translationX;
      const allowed = dx < 0 ? hasOlderSV.get() : hasNewerSV.get();
      tx.set(allowed ? Math.max(-w, Math.min(w, dx)) : dx * 0.15);
    })
    .onEnd((event) => {
      if (transitioning.get()) return;
      const w = widthSV.get();
      const dx = tx.get();
      const allowed = dx < 0 ? hasOlderSV.get() : hasNewerSV.get();
      const fling =
        Math.abs(event.velocityX) > SWIPE_COMMIT_VELOCITY &&
        Math.sign(event.velocityX) === Math.sign(dx);
      if (allowed && (Math.abs(dx) > w * SWIPE_COMMIT_FRACTION || fling)) {
        const direction = dx < 0 ? "older" : "newer";
        const remaining = Math.max(0, 1 - Math.abs(dx) / Math.max(1, w));
        const duration = Math.max(65, Math.round(remaining * 140));
        transitioning.set(true);
        runOnJS(handleBeginSwipe)(direction);
        tx.set(
          withTiming(
            dx < 0 ? -w : w,
            { duration, easing: Easing.out(Easing.cubic) },
            (finished) => {
              runOnJS(handleSwipeSlideDone)(direction, finished ?? false);
            },
          ),
        );
      } else {
        tx.set(withSpring(0, SPRING));
      }
    })
    .onFinalize(() => {
      if (!transitioning.get()) tx.set(withSpring(0, SPRING));
    });

  const contentStyle = useAnimatedStyle(() => ({
    opacity: enterOpacity.get(),
    transform: [{ translateX: tx.get() }, { translateY: enterY.get() }],
  }));
  const leftPeekStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.get() - widthSV.get() }],
  }));
  const rightPeekStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.get() + widthSV.get() }],
  }));

  const actionsValue = useMemo<PullToNextActions>(
    () => ({ release, notifyReady }),
    [release, notifyReady],
  );
  const nextEnvId = enabled ? (next?.environmentId ?? null) : null;
  const nextThreadId = enabled ? (next?.threadId ?? null) : null;
  const nextTitle = enabled ? (next?.title ?? null) : null;
  const nextProjectTitle = enabled ? (next?.projectTitle ?? null) : null;
  const nextUnread = enabled ? (next?.unread ?? false) : false;
  const stateValue = useMemo<PullToNextState>(
    () => ({
      enabled,
      next:
        nextEnvId !== null &&
        nextThreadId !== null &&
        nextTitle !== null &&
        nextProjectTitle !== null
          ? {
              environmentId: nextEnvId,
              threadId: nextThreadId,
              title: nextTitle,
              projectTitle: nextProjectTitle,
              unread: nextUnread,
            }
          : null,
    }),
    [enabled, nextEnvId, nextThreadId, nextTitle, nextProjectTitle, nextUnread],
  );

  const activePeek = enabled ? pinnedPeek : null;
  const leftTarget = activePeek?.side === "left" ? activePeek.target : newerInProject;
  const rightTarget = activePeek?.side === "right" ? activePeek.target : olderInProject;

  return (
    <PullToNextActionsContext value={actionsValue}>
      <PullToNextStateContext value={stateValue}>
        <View
          style={styles.viewport}
          onLayout={(event) => {
            const nextWidth = event.nativeEvent.layout.width;
            if (nextWidth > 0 && nextWidth !== widthSV.get()) {
              widthSV.set(nextWidth);
            }
          }}
        >
          {enabled ? (
            <>
              <SidePeek target={leftTarget} style={leftPeekStyle} />
              <SidePeek target={rightTarget} style={rightPeekStyle} />
            </>
          ) : null}
          <GestureDetector gesture={pan}>
            <Animated.View className="bg-thread-canvas" style={[styles.fill, contentStyle]}>
              {props.children}
            </Animated.View>
          </GestureDetector>
        </View>
      </PullToNextStateContext>
    </PullToNextActionsContext>
  );
}

const SidePeek = memo(function SidePeek(props: {
  readonly target: NextThread | null;
  readonly style: object;
}) {
  const state = useEnvironmentThread(
    props.target ? EnvironmentId.make(props.target.environmentId) : null,
    props.target ? ThreadId.make(props.target.threadId) : null,
  );
  if (props.target === null) return null;
  const data = Option.getOrNull(state.data);
  const loading = data === null && state.status !== "deleted";
  const messages =
    data?.messages
      .filter(
        (message) => message.role !== "system" && !message.workflowScript && message.text.trim(),
      )
      .slice(-4) ?? [];
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="bg-thread-canvas"
      style={[styles.sidePeek, props.style]}
    >
      <View className="bg-screen" style={styles.previewHeader}>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {props.target.projectTitle}
        </Text>
        <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
          {props.target.title}
        </Text>
      </View>
      <View
        style={[
          styles.previewMessages,
          loading ? styles.previewMessagesLoading : styles.previewMessagesBottom,
        ]}
      >
        {loading ? (
          <AppActivityIndicator size="small" />
        ) : (
          messages.map((message) => (
            <View
              key={message.id}
              className={message.role === "user" ? "bg-subtle rounded-2xl" : undefined}
              style={message.role === "user" ? styles.userMessage : styles.assistantMessage}
            >
              <Text
                className="text-sm text-foreground"
                numberOfLines={message.role === "user" ? 4 : 10}
              >
                {message.text.slice(0, 2000)}
              </Text>
            </View>
          ))
        )}
      </View>
      <View className="bg-subtle rounded-2xl" style={styles.previewComposer}>
        <SymbolView
          name="plus"
          size={20}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
        <SymbolView
          name="arrow.up.circle"
          size={28}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </View>
    </Animated.View>
  );
});

export function useThreadPullToNextRelease() {
  return use(PullToNextActionsContext)?.release;
}

export function useNotifyThreadFeedReady() {
  return use(PullToNextActionsContext)?.notifyReady;
}

/** Sits just below the feed's last row, so the bounce past the end reveals it. */
export function ThreadPullToNextHint() {
  // GT has no app-wide provider; screens that translate mount their own.
  return (
    <I18nProvider>
      <PullToNextHint />
    </I18nProvider>
  );
}

function PullToNextHint() {
  const gt = useGT();
  const context = use(PullToNextStateContext);
  const next = context?.next ?? null;
  const hasNext = next !== null;
  const [armed, setArmed] = useState(false);
  useAnimatedReaction(
    () => hasNext && threadFeedOverscroll.get() >= RELEASE_DISTANCE,
    (now, before) => {
      if (before === null || now === before) return;
      runOnJS(setArmed)(now);
      if (now) runOnJS(Haptics.selectionAsync)();
    },
    [hasNext],
  );
  const style = useAnimatedStyle(() => {
    const progress = threadFeedOverscroll.get() / RELEASE_DISTANCE;
    return {
      opacity: interpolate(progress, [0.15, 0.6], [0, 1], Extrapolation.CLAMP),
      transform: [{ scale: interpolate(progress, [0, 1], [0.9, 1], Extrapolation.CLAMP) }],
    };
  });
  const arrowStyle = useAnimatedStyle(() => ({
    transform: [
      {
        rotate: `${interpolate(threadFeedOverscroll.get(), [RELEASE_DISTANCE * 0.7, RELEASE_DISTANCE], [180, 0], Extrapolation.CLAMP)}deg`,
      },
    ],
  }));
  if (!context?.enabled) return null;
  if (next === null)
    return (
      <Animated.View pointerEvents="none" style={[styles.hint, style]}>
        <View style={styles.hintLabels}>
          <Text className="text-sm font-semibold text-foreground">{gt`Nothing to look at`}</Text>
          <Text className="text-xs text-foreground-muted">{gt`No other open threads`}</Text>
        </View>
      </Animated.View>
    );
  return (
    <Animated.View pointerEvents="none" style={[styles.hint, style]}>
      <View className={armed ? "bg-primary" : "bg-subtle"} style={styles.arrowCircle}>
        <Animated.View style={arrowStyle}>
          <SymbolView
            name="arrow.up"
            size={16}
            weight="semibold"
            tintColorClassName={armed ? "accent-primary-foreground" : "accent-icon"}
            type="monochrome"
          />
        </Animated.View>
      </View>
      <View style={styles.hintLabels}>
        <Text className="text-xs text-foreground-muted">
          {armed
            ? gt`Release to open`
            : next.unread
              ? gt`Swipe up for next unread thread`
              : gt`Swipe up for next thread`}
        </Text>
        <Text className="text-sm font-semibold text-foreground" numberOfLines={1}>
          {next.title}
        </Text>
        {next.projectTitle ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {next.projectTitle}
          </Text>
        ) : null}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  viewport: { flex: 1, overflow: "hidden" },
  sidePeek: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, overflow: "hidden" },
  previewHeader: { paddingHorizontal: 20, paddingVertical: 14, gap: 4 },
  previewMessages: {
    flex: 1,
    padding: 20,
    gap: 20,
    overflow: "hidden",
  },
  previewMessagesBottom: { justifyContent: "flex-end" },
  previewMessagesLoading: { justifyContent: "center", alignItems: "center" },
  userMessage: { alignSelf: "flex-end", maxWidth: "90%", padding: 14 },
  assistantMessage: { alignSelf: "stretch" },
  previewComposer: {
    margin: 12,
    padding: 12,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  hint: {
    position: "absolute",
    top: "100%",
    left: 24,
    right: 24,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingTop: 8,
  },
  hintLabels: { flex: 1, gap: 2 },
  arrowCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
});
