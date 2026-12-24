import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { agentNow, countAfter, summarizeWaiting } from "./catch-up";
import { createCatchUpSession } from "./catch-up-session";
import type { RoomState } from "./use-room";

function subscribeToVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);

  return () => document.removeEventListener("visibilitychange", listener);
}

/** The caller remounts for a different room or participant, so the options never change. */
export function useCatchUp(state: RoomState, options: Parameters<typeof createCatchUpSession>[0]) {
  const [session] = useState(() => createCatchUpSession(options));
  const view = useSyncExternalStore(session.subscribe, session.getView);

  const visible = useSyncExternalStore(
    subscribeToVisibility,
    () => document.visibilityState === "visible",
  );

  const panelID = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const railToggleRef = useRef<HTMLButtonElement>(null);
  const tabToggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    session.observe(state, { synced: state.synced, visible });
  }, [session, state, visible]);

  const live = useMemo(
    () =>
      view && {
        agent: agentNow(state),
        newer: countAfter(state.events, view.summary.through.seq),
        open: new Set(summarizeWaiting(state).map((line) => line.key)),
      },
    [state, view],
  );

  function open() {
    flushSync(() => {
      if (view) {
        session.setAside(false);
      } else {
        session.refresh(state);
      }
    });
    headingRef.current?.focus({ preventScroll: true });
  }

  function dismiss() {
    flushSync(() => session.dismiss(state));
    // Only one toggle is on screen at a time; focusing the hidden one does nothing.
    railToggleRef.current?.focus();
    tabToggleRef.current?.focus();
  }

  const toggle = (expanded: boolean) => ({
    panelID,
    expanded,
    disabled: !state.room,
    onToggle: expanded ? dismiss : open,
  });

  return {
    railToggle: { ...toggle(view !== undefined), ref: railToggleRef },
    tabToggle: { ...toggle(view !== undefined && !view.aside), ref: tabToggleRef },
    /** Another phone tab was chosen: the reader is done with the summary. */
    leave() {
      if (view && !view.aside) {
        session.dismiss(state);
      }
    },
    /** A line was followed. On a phone the summary covers the transcript, so it steps aside. */
    makeRoom() {
      const covering = (tabToggleRef.current?.getClientRects().length ?? 0) > 0;

      if (covering) {
        flushSync(() => session.setAside());
        // The line that had focus is now hidden.
        tabToggleRef.current?.focus();
      }
    },
    panel: view &&
      live && {
        id: panelID,
        view,
        ...live,
        headingRef,
        onScope: (scope: "since" | "room") => session.refresh(state, scope),
        onAddNew: () => session.refresh(state, view.summary.since ? "since" : "room"),
        onDismiss: dismiss,
      },
  };
}
