import { z } from "zod";
import {
  signInConfigured,
  signInConfigurationError,
  type SharedAuthEnv,
  type SignedInViewer,
} from "./shared-auth";
import {
  DEMO_ROOM_ID,
  safeParticipantName,
  type ParticipantRole,
  type RoomViewer,
} from "../shared/protocol";

/**
 * The Worker sets this header from the verified Relay session before forwarding a
 * request to a room, after removing any copy the client sent. Rooms trust nothing else.
 */
export const VIEWER_HEADER = "X-Relay-Viewer";

export const DEMO_READ_ONLY_NOTICE =
  "This demo room is read-only. Start a thread to work with the agent.";

export const LIVE_PROMPT_DENIED = "Only room maintainers can prompt or steer the live agent";

const LIVE_CONTRIBUTOR_NOTICE =
  "Only room maintainers can prompt the live agent or approve its requests.";

export interface RoomAccessEnv extends SharedAuthEnv {
  OPENCODE_MODE: "simulation" | "live";
  RAILWAY_TOKEN?: string;
  RAILWAY_API_TOKEN?: string;
  RAILWAY_ENVIRONMENT_ID?: string;
  /** Comma- or space-separated Sidequest subjects that maintain every room and may start live rooms. */
  RELAY_MAINTAINER_SUBS?: string;
  /** Local simulation only: "maintainer" gives signed-out guests maintainer controls. */
  RELAY_SIMULATION_GUEST_ROLE?: string;
}

export interface RoomMode {
  /** The live agent or the Railway sandbox can run, so joining and steering are restricted. */
  restricted: boolean;
  demo: boolean;
}

export type RoomAdmission =
  | { ok: true; viewer: RoomViewer }
  | { ok: false; status: 401 | 403 | 404; closeCode: number; error: string };

export type RoomCreation =
  | { allowed: true; creator?: string }
  | { allowed: false; status: 401 | 403 | 503; error: string };

const GUEST_ID = /^[\w-]{1,64}$/;

export function railwaySandboxConfigured(
  env: Pick<RoomAccessEnv, "RAILWAY_TOKEN" | "RAILWAY_API_TOKEN" | "RAILWAY_ENVIRONMENT_ID">,
): boolean {
  return Boolean((env.RAILWAY_TOKEN ?? env.RAILWAY_API_TOKEN) && env.RAILWAY_ENVIRONMENT_ID);
}

/** Simulation with a configured sandbox still runs commands there, so it is restricted too. */
function restrictedRuntime(env: RoomAccessEnv): boolean {
  return env.OPENCODE_MODE === "live" || railwaySandboxConfigured(env);
}

export function roomMode(env: RoomAccessEnv, roomID: string): RoomMode {
  return { restricted: restrictedRuntime(env), demo: roomID === DEMO_ROOM_ID };
}

export function maintainerSubs(env: Pick<RoomAccessEnv, "RELAY_MAINTAINER_SUBS">): Set<string> {
  return new Set((env.RELAY_MAINTAINER_SUBS ?? "").split(/[\s,]+/).filter(Boolean));
}

export function participantRole(sub: string | undefined, env: RoomAccessEnv): ParticipantRole {
  if (sub) {
    return maintainerSubs(env).has(sub) ? "maintainer" : "contributor";
  }

  return !restrictedRuntime(env) && env.RELAY_SIMULATION_GUEST_ROLE === "maintainer"
    ? "maintainer"
    : "contributor";
}

export function roomCapabilities(
  role: ParticipantRole,
  mode: RoomMode,
): Omit<RoomViewer, "participant"> {
  if (mode.demo) {
    return { canPrompt: false, canManage: false, notice: DEMO_READ_ONLY_NOTICE };
  }

  if (role === "maintainer") {
    return { canPrompt: true, canManage: true };
  }

  return mode.restricted
    ? { canPrompt: false, canManage: false, notice: LIVE_CONTRIBUTOR_NOTICE }
    : { canPrompt: true, canManage: false };
}

export function roomCreation(env: RoomAccessEnv, sub: string | undefined): RoomCreation {
  const restricted = restrictedRuntime(env);

  if (!signInConfigured(env)) {
    return restricted
      ? {
          allowed: false,
          status: 503,
          error: signInConfigurationError(env) ?? "Sign-in unavailable",
        }
      : { allowed: true };
  }

  if (restricted && !maintainerSubs(env).size) {
    return {
      allowed: false,
      status: 503,
      error: "Set RELAY_MAINTAINER_SUBS before starting live rooms",
    };
  }

  if (!sub) {
    return { allowed: false, status: 401, error: "Sign in with Sidequest to start a thread" };
  }

  if (restricted && !maintainerSubs(env).has(sub)) {
    return {
      allowed: false,
      status: 403,
      error: `You cannot start live rooms. Ask a Relay maintainer to add you to RELAY_MAINTAINER_SUBS.`,
    };
  }

  return { allowed: true, creator: sub };
}

export interface ViewerIdentity {
  id: string;
  name: string;
}

/** A signed-in connection is its verified subject; anyone else is a namespaced guest. */
export function viewerIdentity(
  viewer: SignedInViewer | undefined,
  guestID: string | null,
  guestName: string | null,
): ViewerIdentity {
  if (viewer) {
    return { id: `sidequest:${viewer.sub}`, name: viewer.name };
  }

  const id = guestID && GUEST_ID.test(guestID) ? guestID : crypto.randomUUID();

  return { id: `guest:${id}`, name: safeParticipantName(guestName) };
}

const viewerSchema = z.object({
  sub: z.string().min(1),
  name: z.string(),
  sessionId: z.string().min(1),
});

export function forwardWithViewer(request: Request, url: URL, viewer: SignedInViewer | undefined) {
  const forwarded = new Request(url, request);

  for (const header of [VIEWER_HEADER, "X-Relay-GitHub-Login", "Cookie", "Authorization"]) {
    forwarded.headers.delete(header);
  }

  if (viewer) {
    forwarded.headers.set(VIEWER_HEADER, encodeURIComponent(JSON.stringify(viewer)));
  }

  return forwarded;
}

export function requestViewer(request: Request) {
  const header = request.headers.get(VIEWER_HEADER);

  if (!header) {
    return;
  }

  try {
    return viewerSchema.parse(JSON.parse(decodeURIComponent(header)));
  } catch {
    // Invalid internal identity is treated as signed out.
  }
}

/**
 * Compares hosts rather than full origins: local development terminates TLS in a proxy, so the
 * Worker sees http:// while the page is https://. A different scheme on our host is still ours.
 */
export function sameHost(origin: string, requestURL: string | URL): boolean {
  try {
    return new URL(origin).host === new URL(requestURL).host;
  } catch {
    return false;
  }
}

/** Browsers cannot read a failed upgrade's status, so refusals close an accepted socket instead. */
export function rejectedSocket(closeCode: number, reason: string): Response {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(closeCode, reason);

  return new Response(null, { status: 101, webSocket: client });
}
