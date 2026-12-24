import { seenMarkSchema, type SeenMark } from "../shared/handoff";
import { roomMark, summarizeRoom, type CatchUpSource, type CatchUpSummary } from "./catch-up";

/** Shorter gaps (a reload of the socket, a glance at another tab) do not count as leaving. */
export const RETURN_AFTER = 60_000;

/** Stays on this device: another browser gets the whole room, as a first visit does. */
export function seenStorageKey(controlOrigin: string, roomID: string, participantID: string) {
  return `relay:seen:${encodeURIComponent(controlOrigin)}:${encodeURIComponent(roomID)}:${encodeURIComponent(participantID)}`;
}

export function readSeen(key: string): SeenMark | undefined {
  try {
    return seenMarkSchema.safeParse(JSON.parse(window.localStorage.getItem(key) ?? "null")).data;
  } catch {
    return undefined;
  }
}

export function writeSeen(key: string, mark: SeenMark) {
  try {
    window.localStorage.setItem(key, JSON.stringify(mark));
  } catch {
    // Without storage the next visit shows the whole room.
  }
}

export interface CatchUpView {
  summary: CatchUpSummary;
  /** Where the reader left off, even while they look at the whole room. */
  baseline?: SeenMark;
  /** Off screen while the reader follows a line, on a phone. */
  aside: boolean;
}

export interface Presence {
  synced: boolean;
  visible: boolean;
}

interface Resumption {
  awaySince: number;
  at: number;
}

interface CatchUpSessionOptions {
  storageKey: string;
  /** A preview handoff moved this person here: they never left. */
  handedOff: boolean;
}

/**
 * Follows what one person has looked at. While they are present the mark moves with the room;
 * when they come back to something that matters, the summary opens and stays unread until dismissed.
 */
export function createCatchUpSession({ storageKey, handedOff }: CatchUpSessionOptions) {
  let seen = readSeen(storageKey);
  let baseline: SeenMark | undefined;
  let view: CatchUpView | undefined;
  let unread = false;
  // Loading the page is an arrival, however recent the last visit was.
  let awaySince: number | undefined = handedOff && !seen ? Date.now() : 0;
  let resumed: Resumption | undefined;
  const listeners = new Set<() => void>();

  function show(next?: CatchUpView) {
    view = next;

    for (const listener of listeners) {
      listener();
    }
  }

  function markSeen(source: CatchUpSource) {
    const mark = roomMark(source);

    if (!seen || mark.seq > seen.seq || mark.at > seen.at) {
      seen = mark;
      writeSeen(storageKey, mark);
    }
  }

  function leave({ synced }: Presence) {
    if (awaySince !== undefined) {
      return;
    }

    const now = Date.now();

    // A waking phone shows the page before it notices the dead socket: that is one absence.
    awaySince = !synced && resumed && now - resumed.at < RETURN_AFTER ? resumed.awaySince : now;
  }

  function arrive() {
    if (awaySince === undefined) {
      return false;
    }

    const now = Date.now();
    const returned = now - awaySince >= RETURN_AFTER;
    resumed = awaySince > 0 ? { awaySince, at: now } : undefined;
    awaySince = undefined;

    return returned;
  }

  return {
    getView: (): CatchUpView | undefined => view,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    observe(source: CatchUpSource, presence: Presence) {
      if (!presence.synced || !presence.visible) {
        leave(presence);

        return;
      }

      const returned = arrive();

      // A summary on screen counts what is new itself; replacing it would lose the reader's place.
      if (returned && (!view || view.aside)) {
        const summary = summarizeRoom(source, seen);

        if (summary.noteworthy) {
          baseline = seen;
          unread = true;
          show({ summary, baseline, aside: false });
        }
      }

      if (!unread) {
        markSeen(source);
      }
    },
    /** Opens the summary, or brings it up to date without moving where it starts. */
    refresh(source: CatchUpSource, scope: "since" | "room" = "since") {
      show({
        baseline,
        aside: false,
        summary: summarizeRoom(source, scope === "since" ? baseline : undefined),
      });
    },
    setAside(aside = true) {
      if (view) {
        show({ ...view, aside });
      }
    },
    dismiss(source: CatchUpSource) {
      unread = false;
      markSeen(source);
      show();
    },
  };
}
