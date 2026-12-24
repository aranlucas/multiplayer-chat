import { z } from "zod";
import { responseError } from "./response-error";
import { textOrFallback } from "../shared/text-fallback";
import type { HandoffClientState, HandoffParticipant } from "../shared/handoff";

interface HandoffSnapshot {
  participant: HandoffParticipant;
  clientState: Required<Pick<HandoffClientState, "draft" | "mobileTab">> &
    Pick<HandoffClientState, "selectedID" | "seen">;
}

export interface HandoffTarget {
  roomID: string;
  controlOrigin: string;
  revisionID: string;
  url: string;
}

export function startHandoff(
  current: HandoffTarget,
  snapshot: () => HandoffSnapshot,
  onFailure: (message: string) => void,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function transfer() {
    if (controller.signal.aborted) {
      return;
    }

    try {
      const state = snapshot();
      const url = await requestHandoff(current, state, controller.signal);

      if (controller.signal.aborted) {
        return;
      }

      window.sessionStorage.setItem(`relay:${current.roomID}:draft`, state.clientState.draft);
      window.sessionStorage.setItem(
        `relay:${current.roomID}:mobile-tab`,
        state.clientState.mobileTab,
      );

      if (state.clientState.selectedID) {
        window.sessionStorage.setItem(
          `relay:${current.roomID}:selected`,
          state.clientState.selectedID,
        );
      }

      timer = setTimeout(() => window.location.assign(url), 450);
    } catch (failure) {
      if (controller.signal.aborted) {
        return;
      }

      onFailure(failure instanceof Error ? failure.message : "Preview handoff failed");
    }
  }

  // Strict Mode can dispose of this subscription before the request starts.
  queueMicrotask(() => {
    void transfer();
  });

  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

async function requestHandoff(
  { controlOrigin, roomID }: HandoffTarget,
  state: HandoffSnapshot,
  signal: AbortSignal,
) {
  const response = await fetch(
    `${controlOrigin}/api/rooms/${encodeURIComponent(roomID)}/handoffs`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...state, currentOrigin: window.location.origin }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    },
  );

  if (!response.ok) {
    throw await responseError(response, "Unable to move to the preview");
  }

  const result = z
    .object({ url: z.string().optional(), error: z.string().optional() })
    .parse(await response.json());

  if (!result.url) {
    throw new Error(textOrFallback(result.error, "Unable to move to the preview"));
  }

  return result.url;
}
