import type { LegendListRef } from "@legendapp/list/react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import { ArrowUpIcon, Loader2Icon } from "lucide-react";
import {
  createContext,
  memo,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { environmentThreads, useEnvironmentThread } from "../../state/threads";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "~/lib/utils";
import {
  createInitialScrollSwitchGestureState,
  deriveThreadScrollNeighbours,
  extractPeekPreviewMessages,
  hasScrollableAncestorInDirection,
  isTimelineAtEnd,
  PULL_MAX_VISUAL_OFFSET,
  PULL_RELEASE_THRESHOLD,
  recordTimelineNotAtBottom,
  remainingGestureUnlockMs,
  resolveHorizontalWheelDelta,
  resolveVerticalWheelDelta,
  rubberBandPull,
  stepScrollSwitchIdle,
  stepScrollSwitchWheel,
  type ScrollSwitchWheelEffect,
  type ThreadScrollTarget,
} from "./threadScrollSwitch.logic";

const REVEAL_FALLBACK_MS = 400;
const SWIPE_SLIDE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

type ActiveTransition =
  | {
      readonly kind: "older" | "newer";
      readonly target: ThreadScrollTarget;
      readonly targetKey: string;
      slideDone: boolean;
      ready: boolean;
      fallbackTimer: ReturnType<typeof setTimeout> | null;
      animTimer: ReturnType<typeof setTimeout> | null;
    }
  | {
      readonly kind: "pull";
      readonly target: ThreadScrollTarget;
      readonly targetKey: string;
      animDone: boolean;
      ready: boolean;
      fallbackTimer: ReturnType<typeof setTimeout> | null;
      animTimer: ReturnType<typeof setTimeout> | null;
    };

interface ThreadScrollSwitchActions {
  readonly notifyTimelineReady: (threadKey: string) => void;
  readonly setTimelineShiftElement: (element: HTMLDivElement | null) => void;
  readonly setPullHintElement: (element: HTMLDivElement | null) => void;
  readonly setPullArrowElement: (element: HTMLSpanElement | null) => void;
}

interface ThreadScrollSwitchHintState {
  readonly enabled: boolean;
  readonly next: ThreadScrollTarget | null;
  readonly armed: boolean;
}

const ThreadScrollSwitchActionsContext = createContext<ThreadScrollSwitchActions | null>(null);
const ThreadScrollSwitchHintContext = createContext<ThreadScrollSwitchHintState | null>(null);

function usePreloadNeighbourThreads(targets: ReadonlyArray<ThreadScrollTarget>) {
  const keys = targets
    .map((target) => `${target.environmentId}\n${target.threadId}`)
    .filter((key, index, all) => all.indexOf(key) === index)
    .join("\t");
  const mountedRef = useRef<Map<string, () => void>>(new Map());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- diffs mounted neighbour thread atoms in the app registry so unchanged preloads stay warm across switches
  useEffect(() => {
    const nextKeys = new Set(keys.length === 0 ? [] : keys.split("\t"));
    for (const [key, release] of mountedRef.current) {
      if (!nextKeys.has(key)) {
        release();
        mountedRef.current.delete(key);
      }
    }
    const stateAtom = environmentThreads?.stateAtom;
    if (typeof stateAtom !== "function") return;
    for (const key of nextKeys) {
      if (mountedRef.current.has(key)) continue;
      const [environmentId = "", threadId = ""] = key.split("\n");
      if (!environmentId || !threadId) continue;
      mountedRef.current.set(
        key,
        appAtomRegistry.mount(
          stateAtom(
            environmentId as ThreadScrollTarget["environmentId"],
            threadId as ThreadScrollTarget["threadId"],
          ),
        ),
      );
    }
  }, [keys]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases all preloaded thread mounts when the chat column unmounts
  useEffect(
    () => () => {
      for (const release of mountedRef.current.values()) release();
      mountedRef.current.clear();
    },
    [],
  );
}

const ThreadSidePeek = memo(function ThreadSidePeek({
  side,
  target,
  visible,
  onElement,
}: {
  readonly side: "left" | "right";
  readonly target: ThreadScrollTarget | null;
  readonly visible: boolean;
  readonly onElement: (element: HTMLDivElement | null) => void;
}) {
  const threadState = useEnvironmentThread(
    visible && target ? target.environmentId : null,
    visible && target ? target.threadId : null,
  );
  if (target === null) return null;
  const projection = Option.getOrNull(threadState.data);
  const loading = visible && projection === null && threadState.status !== "deleted";
  const messages = extractPeekPreviewMessages(projection);

  return (
    <div
      ref={onElement}
      aria-hidden="true"
      data-thread-side-peek={side}
      className={cn(
        "pointer-events-none absolute inset-0 z-0 flex flex-col overflow-hidden bg-background select-none",
        !visible && "invisible",
      )}
      style={{
        transform: side === "left" ? "translate3d(-100%, 0, 0)" : "translate3d(100%, 0, 0)",
      }}
    >
      <div className="flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center border-b border-border/50 px-5">
        <div className="flex min-w-0 items-baseline gap-2">
          {target.projectTitle ? (
            <span className="truncate text-xs text-muted-foreground">{target.projectTitle}</span>
          ) : null}
          <span className="truncate text-sm font-medium text-foreground">{target.title}</span>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col justify-end overflow-hidden px-4 pb-24 sm:px-6">
        {loading ? (
          <div className="flex flex-1 items-center justify-center">
            <Loader2Icon className="size-4 animate-spin text-muted-foreground/70" />
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-4">
            {messages.map((message) =>
              message.role === "user" ? (
                <div key={message.id} className="flex justify-end">
                  <div className="max-w-[78%] rounded-2xl bg-muted px-3.5 py-2 text-sm text-foreground">
                    <p className="line-clamp-4 whitespace-pre-wrap break-words">{message.text}</p>
                  </div>
                </div>
              ) : (
                <div key={message.id} className="text-sm leading-relaxed text-foreground/90">
                  <p className="line-clamp-8 whitespace-pre-wrap break-words">{message.text}</p>
                </div>
              ),
            )}
          </div>
        )}
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-3 px-4 sm:px-6">
        <div className="mx-auto flex h-12 w-full max-w-(--chat-content-max-width) items-center justify-between rounded-2xl border border-border/60 bg-card/90 px-4 shadow-sm">
          <span className="text-xs text-muted-foreground/70">{target.title}</span>
          <span className="inline-flex size-7 items-center justify-center rounded-full bg-muted text-muted-foreground/70">
            <ArrowUpIcon className="size-3.5" />
          </span>
        </div>
      </div>
    </div>
  );
});

const EMPTY_SHELLS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_PROJECTS: ReadonlyArray<EnvironmentProject> = [];

export function ThreadScrollSwitchProvider(props: {
  readonly enabled: boolean;
  readonly currentRef: ScopedThreadRef | null;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly onNavigate: (target: ThreadScrollTarget) => void;
  readonly children: ReactNode;
}) {
  const { enabled, currentRef, listRef, onNavigate, children } = props;
  const shells = useVisibleThreadShells(enabled);
  const projects = useProjects();
  const nowMinute = useNowMinute();
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const effectiveShells = enabled ? shells : EMPTY_SHELLS;
  const effectiveProjects = enabled ? projects : EMPTY_PROJECTS;

  const neighbours = enabled
    ? deriveThreadScrollNeighbours({
        shells: effectiveShells,
        projects: effectiveProjects,
        currentRef,
        now: nowMinute,
      })
    : { next: null, olderInProject: null, newerInProject: null, preloadTargets: [] };

  usePreloadNeighbourThreads(neighbours.preloadTargets);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const stageContentRef = useRef<HTMLDivElement | null>(null);
  const timelineShiftElRef = useRef<HTMLDivElement | null>(null);
  const leftPeekElRef = useRef<HTMLDivElement | null>(null);
  const rightPeekElRef = useRef<HTMLDivElement | null>(null);
  const pullHintElRef = useRef<HTMLDivElement | null>(null);
  const pullArrowElRef = useRef<HTMLSpanElement | null>(null);

  const setTimelineShiftElement = useStableCallback((element: HTMLDivElement | null) => {
    timelineShiftElRef.current = element;
  });
  const setLeftPeekElement = useStableCallback((element: HTMLDivElement | null) => {
    leftPeekElRef.current = element;
  });
  const setRightPeekElement = useStableCallback((element: HTMLDivElement | null) => {
    rightPeekElRef.current = element;
  });
  const setPullHintElement = useStableCallback((element: HTMLDivElement | null) => {
    pullHintElRef.current = element;
  });
  const setPullArrowElement = useStableCallback((element: HTMLSpanElement | null) => {
    pullArrowElRef.current = element;
  });

  const [peekVisible, setPeekVisible] = useState(false);
  const [armed, setArmed] = useState(false);
  const [pinnedPeek, setPinnedPeek] = useState<{
    readonly target: ThreadScrollTarget;
    readonly side: "left" | "right";
  } | null>(null);

  if (!enabled && pinnedPeek !== null) {
    setPinnedPeek(null);
  }
  if (!enabled && peekVisible) {
    setPeekVisible(false);
  }
  if (!enabled && armed) {
    setArmed(false);
  }

  const stateRef = useRef({
    gesture: createInitialScrollSwitchGestureState(),
    visualPull: 0,
    targetVisualPull: 0,
    visualTx: 0,
    targetVisualTx: 0,
    idleTimer: null as ReturnType<typeof setTimeout> | null,
    rafId: null as number | null,
    lastFrameAt: 0,
    transition: null as ActiveTransition | null,
    clearPeekRaf1: null as number | null,
    clearPeekRaf2: null as number | null,
    pullAnimTimer: null as ReturnType<typeof setTimeout> | null,
  });

  const gestureIdleRunnerRef = useRef<() => void>(() => {});

  const latestRef = useRef({
    enabled,
    neighbours,
    prefersReducedMotion,
    listRef,
    onNavigate,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest render props/targets into a ref for passive-disabled wheel and animation listeners
  useLayoutEffect(() => {
    latestRef.current = {
      enabled,
      neighbours,
      prefersReducedMotion,
      listRef,
      onNavigate,
    };
  });

  const applyPullStyles = (visualPull: number, rawPull: number) => {
    const timelineEl = timelineShiftElRef.current;
    if (timelineEl && stateRef.current.transition?.kind !== "pull") {
      if (visualPull > 0.25) {
        timelineEl.style.transform = `translate3d(0, ${(-visualPull).toFixed(2)}px, 0)`;
      } else {
        timelineEl.style.transform = "";
      }
    }

    const hintEl = pullHintElRef.current;
    if (hintEl) {
      if (visualPull > 0.5) {
        const progress = Math.min(1, rawPull / PULL_RELEASE_THRESHOLD);
        const opacity = Math.max(0, Math.min(1, (progress - 0.1) / 0.55));
        const scale = 0.92 + 0.08 * progress;
        const offsetY = Math.max(0, 18 * (1 - progress));
        hintEl.style.opacity = opacity.toFixed(3);
        hintEl.style.transform = `translate3d(0, ${offsetY.toFixed(2)}px, 0) scale(${scale.toFixed(3)})`;
        hintEl.style.visibility = "visible";
      } else {
        hintEl.style.opacity = "0";
        hintEl.style.transform = "translate3d(0, 18px, 0) scale(0.92)";
        hintEl.style.visibility = "hidden";
      }
    }

    const arrowEl = pullArrowElRef.current;
    if (arrowEl) {
      const progress = Math.max(0, Math.min(1, (rawPull / PULL_RELEASE_THRESHOLD - 0.65) / 0.35));
      const deg = 180 * (1 - progress);
      arrowEl.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    }
  };

  const applyHorizontalStyles = (visualTx: number) => {
    const width = stageRef.current?.clientWidth || 1;
    const contentEl = stageContentRef.current;
    if (contentEl && stateRef.current.transition === null) {
      contentEl.style.transition = "";
      if (Math.abs(visualTx) > 0.25) {
        contentEl.style.transform = `translate3d(${visualTx.toFixed(2)}px, 0, 0)`;
      } else {
        contentEl.style.transform = "";
      }
    }
    const leftEl = leftPeekElRef.current;
    if (leftEl) {
      leftEl.style.transition = "";
      leftEl.style.transform = `translate3d(${(visualTx - width).toFixed(2)}px, 0, 0)`;
    }
    const rightEl = rightPeekElRef.current;
    if (rightEl) {
      rightEl.style.transition = "";
      rightEl.style.transform = `translate3d(${(visualTx + width).toFixed(2)}px, 0, 0)`;
    }
  };

  const cancelAnimationLoop = useStableCallback(() => {
    const s = stateRef.current;
    if (s.rafId !== null) {
      cancelAnimationFrame(s.rafId);
      s.rafId = null;
    }
  });

  const cancelVisualTimers = useStableCallback(() => {
    const s = stateRef.current;
    if (s.clearPeekRaf1 !== null) {
      cancelAnimationFrame(s.clearPeekRaf1);
      s.clearPeekRaf1 = null;
    }
    if (s.clearPeekRaf2 !== null) {
      cancelAnimationFrame(s.clearPeekRaf2);
      s.clearPeekRaf2 = null;
    }
    if (s.pullAnimTimer !== null) {
      clearTimeout(s.pullAnimTimer);
      s.pullAnimTimer = null;
    }
  });

  const cancelGestureIdleTimer = useStableCallback(() => {
    const s = stateRef.current;
    if (s.idleTimer !== null) {
      clearTimeout(s.idleTimer);
      s.idleTimer = null;
    }
  });

  const scheduleGestureIdleTimer = useStableCallback((delayMs: number | null) => {
    const s = stateRef.current;
    if (s.idleTimer !== null) {
      clearTimeout(s.idleTimer);
      s.idleTimer = null;
    }
    if (delayMs !== null) {
      s.idleTimer = setTimeout(() => {
        gestureIdleRunnerRef.current();
      }, delayMs);
    }
  });

  const clearActiveTransition = useStableCallback(() => {
    const t = stateRef.current.transition;
    if (t === null) return;
    if (t.fallbackTimer !== null) clearTimeout(t.fallbackTimer);
    if (t.animTimer !== null) clearTimeout(t.animTimer);
    stateRef.current.transition = null;
  });

  const resetVisualState = useStableCallback(() => {
    cancelAnimationLoop();
    const s = stateRef.current;
    s.visualPull = 0;
    s.targetVisualPull = 0;
    s.visualTx = 0;
    s.targetVisualTx = 0;
    if (stageContentRef.current) {
      stageContentRef.current.style.transition = "";
      stageContentRef.current.style.transform = "";
      stageContentRef.current.style.visibility = "";
    }
    if (timelineShiftElRef.current) {
      timelineShiftElRef.current.style.transition = "";
      timelineShiftElRef.current.style.transform = "";
      timelineShiftElRef.current.style.opacity = "";
    }
    applyPullStyles(0, 0);
    applyHorizontalStyles(0);
    setArmed(false);
    setPeekVisible(false);
  });

  const resetAllState = useStableCallback(() => {
    cancelGestureIdleTimer();
    cancelVisualTimers();
    clearActiveTransition();
    resetVisualState();
    stateRef.current.gesture = createInitialScrollSwitchGestureState();
  });

  const startAnimationLoop = useStableCallback(() => {
    const s = stateRef.current;
    if (s.rafId !== null) return;
    s.lastFrameAt = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - s.lastFrameAt) / 1000));
      s.lastFrameAt = now;
      if (s.transition !== null) {
        s.rafId = null;
        return;
      }

      const factor = 1 - Math.exp(-dt * 24);
      let active = false;

      if (Math.abs(s.targetVisualPull - s.visualPull) > 0.35) {
        s.visualPull += (s.targetVisualPull - s.visualPull) * factor;
        active = true;
      } else {
        s.visualPull = s.targetVisualPull;
      }
      applyPullStyles(s.visualPull, s.gesture.rawPull);

      if (Math.abs(s.targetVisualTx - s.visualTx) > 0.35) {
        s.visualTx += (s.targetVisualTx - s.visualTx) * factor;
        active = true;
      } else {
        s.visualTx = s.targetVisualTx;
      }
      applyHorizontalStyles(s.visualTx);

      if (
        !active &&
        s.targetVisualTx === 0 &&
        s.targetVisualPull === 0 &&
        s.gesture.mode !== "pulling" &&
        s.gesture.mode !== "swiping"
      ) {
        s.rafId = null;
        if (stageContentRef.current) stageContentRef.current.style.transform = "";
        if (timelineShiftElRef.current) timelineShiftElRef.current.style.transform = "";
        setPeekVisible(false);
        return;
      }

      if (active) {
        s.rafId = requestAnimationFrame(step);
      } else {
        s.rafId = null;
      }
    };
    s.rafId = requestAnimationFrame(step);
  });

  const finishHorizontalTransition = (
    transition: Extract<ActiveTransition, { readonly kind: "older" | "newer" }>,
  ) => {
    const s = stateRef.current;
    if (s.transition !== transition) return;
    if (transition.fallbackTimer !== null) {
      clearTimeout(transition.fallbackTimer);
      transition.fallbackTimer = null;
    }
    if (transition.animTimer !== null) {
      clearTimeout(transition.animTimer);
      transition.animTimer = null;
    }
    s.transition = null;
    s.visualTx = 0;
    s.targetVisualTx = 0;

    if (stageContentRef.current) {
      stageContentRef.current.style.transition = "";
      stageContentRef.current.style.transform = "";
      stageContentRef.current.style.visibility = "";
    }
    if (leftPeekElRef.current) {
      leftPeekElRef.current.style.transition = "";
    }
    if (rightPeekElRef.current) {
      rightPeekElRef.current.style.transition = "";
    }

    s.clearPeekRaf1 = requestAnimationFrame(() => {
      s.clearPeekRaf1 = null;
      s.clearPeekRaf2 = requestAnimationFrame(() => {
        s.clearPeekRaf2 = null;
        if (stateRef.current.transition === null) {
          setPinnedPeek(null);
          setPeekVisible(false);
          applyHorizontalStyles(0);
        }
      });
    });

    if (s.gesture.mode === "locked" && s.idleTimer === null) {
      const remaining = remainingGestureUnlockMs(s.gesture, performance.now());
      if (remaining > 0) {
        scheduleGestureIdleTimer(remaining);
      } else {
        gestureIdleRunnerRef.current();
      }
    }
  };

  const finishPullTransition = (
    transition: Extract<ActiveTransition, { readonly kind: "pull" }>,
  ) => {
    const s = stateRef.current;
    if (s.transition !== transition) return;
    if (transition.fallbackTimer !== null) {
      clearTimeout(transition.fallbackTimer);
      transition.fallbackTimer = null;
    }
    if (transition.animTimer !== null) {
      clearTimeout(transition.animTimer);
      transition.animTimer = null;
    }
    s.transition = null;
    s.visualPull = 0;
    s.targetVisualPull = 0;
    applyPullStyles(0, 0);
    setArmed(false);

    const timelineEl = timelineShiftElRef.current;
    if (timelineEl && !latestRef.current.prefersReducedMotion) {
      timelineEl.style.transition = "none";
      timelineEl.style.opacity = "0";
      timelineEl.style.transform = "translate3d(0, 56px, 0)";
      void timelineEl.offsetHeight;
      timelineEl.style.transition = `transform 180ms ${SWIPE_SLIDE_EASING}, opacity 140ms ease-out`;
      timelineEl.style.opacity = "1";
      timelineEl.style.transform = "translate3d(0, 0, 0)";
      s.pullAnimTimer = setTimeout(() => {
        s.pullAnimTimer = null;
        if (timelineShiftElRef.current && stateRef.current.transition === null) {
          timelineShiftElRef.current.style.transition = "";
          timelineShiftElRef.current.style.transform = "";
          timelineShiftElRef.current.style.opacity = "";
        }
      }, 200);
    } else if (timelineEl) {
      timelineEl.style.transition = "";
      timelineEl.style.transform = "";
      timelineEl.style.opacity = "";
    }

    if (s.gesture.mode === "locked" && s.idleTimer === null) {
      const remaining = remainingGestureUnlockMs(s.gesture, performance.now());
      if (remaining > 0) {
        scheduleGestureIdleTimer(remaining);
      } else {
        gestureIdleRunnerRef.current();
      }
    }
  };

  const commitPullTransition = useStableCallback((target: ThreadScrollTarget) => {
    const s = stateRef.current;
    cancelVisualTimers();
    cancelAnimationLoop();
    clearActiveTransition();

    const targetKey = scopedThreadKey({
      environmentId: target.environmentId,
      threadId: target.threadId,
    });

    if (latestRef.current.prefersReducedMotion) {
      resetVisualState();
      latestRef.current.onNavigate(target);
      return;
    }

    const transition: Extract<ActiveTransition, { readonly kind: "pull" }> = {
      kind: "pull",
      target,
      targetKey,
      animDone: false,
      ready: false,
      fallbackTimer: null,
      animTimer: null,
    };
    s.transition = transition;
    transition.fallbackTimer = setTimeout(() => {
      finishPullTransition(transition);
    }, REVEAL_FALLBACK_MS);

    const timelineEl = timelineShiftElRef.current;
    if (timelineEl) {
      const currentPull = s.visualPull;
      timelineEl.style.transition = "transform 105ms ease-out, opacity 90ms ease-out";
      timelineEl.style.transform = `translate3d(0, ${(-(currentPull + 44)).toFixed(2)}px, 0)`;
      timelineEl.style.opacity = "0";
    }
    applyPullStyles(0, 0);
    setArmed(false);

    transition.animTimer = setTimeout(() => {
      transition.animTimer = null;
      if (stateRef.current.transition !== transition) return;
      transition.animDone = true;
      if (transition.ready) {
        finishPullTransition(transition);
      }
    }, 105);

    latestRef.current.onNavigate(target);
  });

  const commitHorizontalTransition = useStableCallback(
    (direction: "older" | "newer", target: ThreadScrollTarget) => {
      const s = stateRef.current;
      cancelVisualTimers();
      cancelAnimationLoop();
      clearActiveTransition();

      const targetKey = scopedThreadKey({
        environmentId: target.environmentId,
        threadId: target.threadId,
      });

      if (latestRef.current.prefersReducedMotion) {
        resetVisualState();
        latestRef.current.onNavigate(target);
        return;
      }

      const width = stageRef.current?.clientWidth || 1;
      const destTx = direction === "older" ? -width : width;
      const remaining = Math.max(0, 1 - Math.abs(s.visualTx) / width);
      const duration = Math.max(70, Math.round(remaining * 145));

      const transition: Extract<ActiveTransition, { readonly kind: "older" | "newer" }> = {
        kind: direction,
        target,
        targetKey,
        slideDone: false,
        ready: false,
        fallbackTimer: null,
        animTimer: null,
      };
      s.transition = transition;
      setPeekVisible(true);
      setPinnedPeek({
        target,
        side: direction === "older" ? "right" : "left",
      });

      const contentEl = stageContentRef.current;
      const activePeekEl = direction === "older" ? rightPeekElRef.current : leftPeekElRef.current;
      if (contentEl) {
        contentEl.style.transition = `transform ${duration}ms ${SWIPE_SLIDE_EASING}`;
        contentEl.style.transform = `translate3d(${destTx}px, 0, 0)`;
      }
      if (activePeekEl) {
        activePeekEl.style.transition = `transform ${duration}ms ${SWIPE_SLIDE_EASING}`;
        activePeekEl.style.transform = "translate3d(0, 0, 0)";
      }

      transition.animTimer = setTimeout(() => {
        transition.animTimer = null;
        if (stateRef.current.transition !== transition) return;
        transition.slideDone = true;
        if (stageContentRef.current) {
          stageContentRef.current.style.visibility = "hidden";
        }
        latestRef.current.onNavigate(target);
        if (transition.ready) {
          finishHorizontalTransition(transition);
          return;
        }
        transition.fallbackTimer = setTimeout(() => {
          finishHorizontalTransition(transition);
        }, REVEAL_FALLBACK_MS);
      }, duration);
    },
  );

  const notifyTimelineReady = useStableCallback((threadKey: string) => {
    const transition = stateRef.current.transition;
    if (transition === null || transition.targetKey !== threadKey) return;
    transition.ready = true;
    if (transition.kind === "pull") {
      if (transition.animDone) finishPullTransition(transition);
    } else if (transition.slideDone) {
      finishHorizontalTransition(transition);
    }
  });

  const applyWheelEffect = useStableCallback(
    (
      effect: ScrollSwitchWheelEffect,
      currentNeighbours: ReturnType<typeof deriveThreadScrollNeighbours>,
    ) => {
      const s = stateRef.current;
      switch (effect.kind) {
        case "none":
          return;
        case "update-pull":
          s.targetVisualPull = rubberBandPull(s.gesture.rawPull, PULL_MAX_VISUAL_OFFSET);
          setArmed(effect.armed);
          startAnimationLoop();
          return;
        case "cancel-pull":
          s.targetVisualPull = 0;
          setArmed(false);
          startAnimationLoop();
          return;
        case "update-swipe":
          s.targetVisualTx = s.gesture.rawTx;
          setPeekVisible(true);
          startAnimationLoop();
          return;
        case "cancel-swipe":
          s.targetVisualTx = 0;
          startAnimationLoop();
          return;
        case "commit-pull":
          if (currentNeighbours.next !== null) {
            commitPullTransition(currentNeighbours.next);
          }
          return;
        case "commit-horizontal": {
          const target =
            effect.direction === "older"
              ? currentNeighbours.olderInProject
              : currentNeighbours.newerInProject;
          if (target !== null) {
            commitHorizontalTransition(effect.direction, target);
          }
          return;
        }
      }
    },
  );

  const runGestureIdle = useStableCallback(() => {
    const s = stateRef.current;
    s.idleTimer = null;
    if (!latestRef.current.enabled) return;
    const stageWidth = stageRef.current?.clientWidth || 1;
    const { neighbours: currentNeighbours } = latestRef.current;
    const result = stepScrollSwitchIdle(s.gesture, {
      now: performance.now(),
      stageWidth,
      transitioning: s.transition !== null,
      hasNext: currentNeighbours.next !== null,
      hasOlderInProject: currentNeighbours.olderInProject !== null,
      hasNewerInProject: currentNeighbours.newerInProject !== null,
    });
    s.gesture = result.state;
    scheduleGestureIdleTimer(result.nextIdleTimerMs);
    applyWheelEffect(result.effect, currentNeighbours);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps idle-step runner ref synchronized for transition-completion unlock checks
  useLayoutEffect(() => {
    gestureIdleRunnerRef.current = runGestureIdle;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks scroll container bottom-landing timestamps and attaches a non-passive wheel listener for macOS mouse/trackpad overscroll and swipe
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!enabled || !stageEl) {
      resetAllState();
      return;
    }

    const getScrollElement = () =>
      (latestRef.current.listRef.current?.getScrollableNode() as HTMLElement | null) ?? null;

    const handleScrollCapture = (event: Event) => {
      const scrollEl = getScrollElement();
      if (event.target !== scrollEl) return;
      if (!isTimelineAtEnd(scrollEl)) {
        stateRef.current.gesture = recordTimelineNotAtBottom(
          stateRef.current.gesture,
          performance.now(),
        );
      }
    };

    const handleWheel = (event: WheelEvent) => {
      const { enabled: isEnabled, neighbours: currentNeighbours } = latestRef.current;
      const s = stateRef.current;
      if (!isEnabled) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      const now = performance.now();
      const stageWidth = stageEl.clientWidth || 1;
      const stageHeight = stageEl.clientHeight || 1;
      const rawDx = resolveHorizontalWheelDelta(event, stageWidth);
      const rawDy = event.shiftKey ? 0 : resolveVerticalWheelDelta(event, stageHeight);
      const scrollEl = getScrollElement();
      const atBottom = isTimelineAtEnd(scrollEl);

      const result = stepScrollSwitchWheel(s.gesture, {
        now,
        rawDx,
        rawDy,
        shiftKey: event.shiftKey,
        stageWidth,
        atBottom,
        transitioning: s.transition !== null,
        hasNext: currentNeighbours.next !== null,
        hasOlderInProject: currentNeighbours.olderInProject !== null,
        hasNewerInProject: currentNeighbours.newerInProject !== null,
        hasScrollableXAncestor: () =>
          hasScrollableAncestorInDirection(event.target, stageEl, "x", rawDx),
        hasScrollableYAncestor: () =>
          hasScrollableAncestorInDirection(event.target, stageEl, "y", rawDy),
      });

      s.gesture = result.state;
      if (result.preventDefault) {
        event.preventDefault();
      }
      scheduleGestureIdleTimer(result.nextIdleTimerMs);
      applyWheelEffect(result.effect, currentNeighbours);
    };

    stageEl.addEventListener("scroll", handleScrollCapture, true);
    stageEl.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      stageEl.removeEventListener("scroll", handleScrollCapture, true);
      stageEl.removeEventListener("wheel", handleWheel);
      cancelVisualTimers();
      cancelGestureIdleTimer();
    };
  }, [
    applyWheelEffect,
    cancelGestureIdleTimer,
    cancelVisualTimers,
    enabled,
    resetAllState,
    scheduleGestureIdleTimer,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up active animations and timers on unmount
  useEffect(
    () => () => {
      cancelGestureIdleTimer();
      cancelVisualTimers();
      cancelAnimationLoop();
      clearActiveTransition();
    },
    [cancelAnimationLoop, cancelGestureIdleTimer, cancelVisualTimers, clearActiveTransition],
  );

  const actionsValue: ThreadScrollSwitchActions = {
    notifyTimelineReady,
    setTimelineShiftElement,
    setPullHintElement,
    setPullArrowElement,
  };

  const nextEnvId = enabled ? (neighbours.next?.environmentId ?? null) : null;
  const nextThreadId = enabled ? (neighbours.next?.threadId ?? null) : null;
  const nextTitle = enabled ? (neighbours.next?.title ?? null) : null;
  const nextProjectTitle = enabled ? (neighbours.next?.projectTitle ?? null) : null;
  const hintValue: ThreadScrollSwitchHintState = {
    enabled,
    next:
      nextEnvId !== null && nextThreadId !== null && nextTitle !== null && nextProjectTitle !== null
        ? {
            environmentId: nextEnvId,
            threadId: nextThreadId,
            title: nextTitle,
            projectTitle: nextProjectTitle,
          }
        : null,
    armed,
  };

  const activePeek = enabled ? pinnedPeek : null;
  const leftTarget = activePeek?.side === "left" ? activePeek.target : neighbours.newerInProject;
  const rightTarget = activePeek?.side === "right" ? activePeek.target : neighbours.olderInProject;
  const showPeeks = peekVisible || activePeek !== null;

  return (
    <ThreadScrollSwitchActionsContext value={actionsValue}>
      <ThreadScrollSwitchHintContext value={hintValue}>
        <div
          ref={stageRef}
          data-thread-scroll-switch={enabled ? "true" : undefined}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden overscroll-x-contain"
        >
          {enabled ? (
            <>
              <ThreadSidePeek
                side="left"
                target={leftTarget}
                visible={showPeeks}
                onElement={setLeftPeekElement}
              />
              <ThreadSidePeek
                side="right"
                target={rightTarget}
                visible={showPeeks}
                onElement={setRightPeekElement}
              />
            </>
          ) : null}
          <div
            ref={stageContentRef}
            className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col bg-background"
          >
            {children}
          </div>
        </div>
      </ThreadScrollSwitchHintContext>
    </ThreadScrollSwitchActionsContext>
  );
}

export function useThreadScrollNotifyReady(): ((threadKey: string) => void) | undefined {
  return use(ThreadScrollSwitchActionsContext)?.notifyTimelineReady;
}

export function ThreadScrollTimelineShift(props: { readonly children: ReactNode }) {
  const actions = use(ThreadScrollSwitchActionsContext);
  return (
    <div
      ref={actions?.setTimelineShiftElement}
      className="relative flex min-h-0 flex-1 flex-col bg-background"
    >
      {props.children}
    </div>
  );
}

export function ThreadScrollPullHint(props: { readonly bottomOffset: number }) {
  const gt = useGT();
  const actions = use(ThreadScrollSwitchActionsContext);
  const hint = use(ThreadScrollSwitchHintContext);
  if (!hint?.enabled) return null;

  return (
    <div
      ref={actions?.setPullHintElement}
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 z-15 flex justify-center px-4"
      style={{
        bottom: props.bottomOffset,
        opacity: 0,
        visibility: "hidden",
        transform: "translate3d(0, 18px, 0) scale(0.92)",
      }}
    >
      {hint.next === null ? (
        <div className="flex flex-col items-center gap-0.5 rounded-2xl border border-border/60 bg-background/90 px-4 py-2 text-center shadow-sm backdrop-blur-sm">
          <span className="text-xs font-medium text-foreground">
            <T>Nothing to look at</T>
          </span>
          <span className="text-2xs text-muted-foreground">
            <T>No other open threads</T>
          </span>
        </div>
      ) : (
        <div className="flex max-w-sm items-center gap-3 rounded-2xl border border-border/60 bg-background/92 px-3.5 py-2 shadow-sm backdrop-blur-sm">
          <span
            className={cn(
              "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150",
              hint.armed ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
            )}
          >
            <span ref={actions?.setPullArrowElement} className="inline-flex">
              <ArrowUpIcon className="size-3.5" />
            </span>
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-2xs text-muted-foreground">
              {hint.armed ? gt`Release to open` : gt`Scroll more for next thread`}
            </p>
            <p className="truncate text-xs font-medium text-foreground">{hint.next.title}</p>
            {hint.next.projectTitle ? (
              <p className="truncate text-2xs text-muted-foreground">{hint.next.projectTitle}</p>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
