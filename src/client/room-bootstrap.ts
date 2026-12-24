import { seenStorageKey, writeSeen } from "./catch-up-session";
import { draftStorageKey, writeDraft } from "./draft-storage";
import { responseError } from "./response-error";
import { handoffClientStateSchema, type HandoffClientState } from "../shared/handoff";
import { DEMO_ROOM_ID } from "../shared/protocol";
import { textOrFallback } from "../shared/text-fallback";
import { z } from "zod";
import { getIdentity, rememberIdentity, roomIdentitySchema, type RoomIdentity } from "./use-room";

export interface RelayBootstrap {
  roomID: string;
  controlOrigin: string;
  identity: RoomIdentity;
  resumeState?: HandoffClientState;
  draftStorageFailed?: boolean;
}

/** Asks Relay to create a room. Signed-out visitors sign in with Sidequest first. */
export async function createThread(
  controlOrigin = window.location.origin,
  navigate = (url: string) => window.location.assign(url),
): Promise<void> {
  // Previews send people back to Relay, which owns sign-in and room creation.
  if (controlOrigin !== window.location.origin) {
    navigate(`${controlOrigin}/`);

    return;
  }

  const response = await fetch("/api/rooms", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });

  if (response.status === 401) {
    const returnTo = `${window.location.pathname}${window.location.search}`;
    navigate(`/api/auth/start?return=${encodeURIComponent(returnTo)}`);

    return;
  }

  if (!response.ok) {
    throw await responseError(response, "Unable to start a thread");
  }

  const { roomID } = z.object({ roomID: z.string() }).parse(await response.json());
  navigate(`/r/${encodeURIComponent(roomID)}${window.location.search}`);
}

export async function resolveRelayBootstrap(): Promise<RelayBootstrap> {
  const roomID = window.location.pathname.match(/^\/r\/([^/]+)/)?.[1] ?? DEMO_ROOM_ID;
  const params = new URLSearchParams(window.location.search);
  const storedControl = window.sessionStorage.getItem("relay:control-origin");

  const controlOrigin = safeOrigin(
    params.get("control") ?? storedControl ?? window.location.origin,
  );

  window.sessionStorage.setItem("relay:control-origin", controlOrigin);

  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const handoff = fragment.get("handoff");

  if (!handoff) {
    return { roomID, controlOrigin, identity: getIdentity(roomID) };
  }

  const response = await fetch(
    `${controlOrigin}/api/rooms/${encodeURIComponent(roomID)}/handoffs/redeem`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: handoff }),
    },
  );

  if (!response.ok) {
    throw await responseError(response, "Unable to enter the deployed room");
  }

  const result = z
    .object({
      participant: roomIdentitySchema.optional(),
      clientState: handoffClientStateSchema.optional(),
      error: z.string().optional(),
    })
    .parse(await response.json());

  if (!result.participant) {
    throw new Error(textOrFallback(result.error, "Unable to enter the deployed room"));
  }

  rememberIdentity(roomID, result.participant);

  const draft = result.clientState?.draft;

  const draftStorageFailed =
    draft !== undefined &&
    !writeDraft(draftStorageKey(controlOrigin, roomID, result.participant.id), draft);

  rememberClientState(roomID, result.clientState);

  if (result.clientState?.seen) {
    writeSeen(
      seenStorageKey(controlOrigin, roomID, result.participant.id),
      result.clientState.seen,
    );
  }

  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);

  return {
    roomID,
    controlOrigin,
    identity: result.participant,
    resumeState: result.clientState,
    draftStorageFailed,
  };
}

function rememberClientState(roomID: string, state: RelayBootstrap["resumeState"]) {
  if (!state) {
    return;
  }

  if (state.selectedID !== undefined) {
    window.sessionStorage.setItem(`relay:${roomID}:selected`, state.selectedID);
  }

  if (state.mobileTab !== undefined) {
    window.sessionStorage.setItem(`relay:${roomID}:mobile-tab`, state.mobileTab);
  }
}

function safeOrigin(value: string): string {
  const url = new URL(value, window.location.origin);
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";

  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    return window.location.origin;
  }

  return url.origin;
}

/** Ends the Relay session only; the shared Sidequest account may stay signed in. */
export async function signOut(
  navigate = (url: string) => window.location.assign(url),
): Promise<void> {
  const response = await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });

  if (!response.ok) {
    throw await responseError(response, "Unable to sign out");
  }

  navigate("/");
}
