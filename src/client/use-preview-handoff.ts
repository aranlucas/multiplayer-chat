import { readSeen, seenStorageKey } from "./catch-up-session";
import { startHandoff, type HandoffTarget } from "./preview-handoff";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import type { RoomRevision } from "../shared/protocol";
import type { RoomIdentity } from "./use-room";
import type { MobileTab } from "../shared/handoff";

interface HandoffOptions {
  roomID: string;
  controlOrigin: string;
  revision?: RoomRevision;
  identity: RoomIdentity;
  draft: string;
  selectedID?: string;
  mobileTab: MobileTab;
}

interface HandoffFailure {
  destination: HandoffTarget;
  attempt: number;
  message: string;
}

export function usePreviewHandoff(options: HandoffOptions) {
  const { roomID, controlOrigin, revision } = options;
  const target = revision?.status === "ready" ? revision.previewURL : undefined;
  const revisionID = revision?.id;
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<HandoffFailure>();

  const destination = useMemo(() => {
    if (!target || !revisionID || new URL(target).origin === window.location.origin) {
      return;
    }

    return { url: target, revisionID, controlOrigin, roomID };
  }, [target, revisionID, controlOrigin, roomID]);

  const error =
    failure && failure.destination === destination && failure.attempt === attempt
      ? failure.message
      : undefined;

  const snapshot = useEffectEvent(() => {
    const { identity, draft, selectedID, mobileTab } = options;

    const seen = readSeen(seenStorageKey(controlOrigin, roomID, identity.id));

    return { participant: identity, clientState: { draft, selectedID, mobileTab, seen } };
  });

  useEffect((): (() => void) | undefined => {
    // Activation is room-wide, but each participant must move independently.
    if (!destination) {
      return undefined;
    }

    return startHandoff(
      destination,
      () => snapshot(),
      (message) => {
        setFailure({ destination, attempt, message });
      },
    );
  }, [destination, attempt]);

  return {
    transitioning: destination !== undefined && error === undefined,
    error,
    retry: () => setAttempt((value) => value + 1),
  };
}
