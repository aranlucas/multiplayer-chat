import { githubOAuthConfigured, type GitHubOAuthEnv } from "./github-auth";
import {
  DEMO_ROOM_ID,
  safeParticipantName,
  type ParticipantRole,
  type RoomViewer,
} from "../shared/protocol";

/**
 * The Worker sets this header from the encrypted GitHub session cookie before forwarding a
 * request to a room, after removing any copy the client sent. Rooms trust nothing else.
 */
export const VIEWER_LOGIN_HEADER = "X-Relay-GitHub-Login";

export const DEMO_READ_ONLY_NOTICE =
  "This demo room is read-only. Start a thread to work with the agent.";

export const LIVE_PROMPT_DENIED = "Only room maintainers can prompt or steer the live agent";

const LIVE_CONTRIBUTOR_NOTICE =
  "Only room maintainers can prompt the live agent or approve its requests.";

export interface RoomAccessEnv extends GitHubOAuthEnv {
  OPENCODE_MODE: "simulation" | "live";
  RAILWAY_TOKEN?: string;
  RAILWAY_API_TOKEN?: string;
  RAILWAY_ENVIRONMENT_ID?: string;
  /** Comma- or space-separated GitHub logins that maintain every room and may start live rooms. */
  RELAY_MAINTAINERS?: string;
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

const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;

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

export function maintainerLogins(env: Pick<RoomAccessEnv, "RELAY_MAINTAINERS">): Set<string> {
  return new Set(
    (env.RELAY_MAINTAINERS ?? "")
      .split(/[\s,]+/)
      .map((login) => login.toLowerCase())
      .filter(Boolean),
  );
}

/** Roles come from the server: the room's creator and allowlisted logins maintain it. */
export function participantRole(
  login: string | undefined,
  creator: string | undefined,
  env: RoomAccessEnv,
): ParticipantRole {
  if (!login) {
    return !restrictedRuntime(env) && env.RELAY_SIMULATION_GUEST_ROLE === "maintainer"
      ? "maintainer"
      : "contributor";
  }

  const normalized = login.toLowerCase();

  return normalized === creator?.toLowerCase() || maintainerLogins(env).has(normalized)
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

export function roomCreation(env: RoomAccessEnv, login: string | undefined): RoomCreation {
  const restricted = restrictedRuntime(env);

  if (!githubOAuthConfigured(env)) {
    return restricted
      ? {
          allowed: false,
          status: 503,
          error: "Configure GitHub sign-in before starting rooms that use the agent sandbox",
        }
      : { allowed: true };
  }

  if (!login) {
    return { allowed: false, status: 401, error: "Sign in with GitHub to start a thread" };
  }

  if (restricted && !maintainerLogins(env).has(login.toLowerCase())) {
    return {
      allowed: false,
      status: 403,
      error: `@${login} cannot start live rooms. Ask a Relay maintainer to add you to RELAY_MAINTAINERS.`,
    };
  }

  return { allowed: true, creator: login };
}

export interface ViewerIdentity {
  id: string;
  name: string;
}

/** A signed-in connection is its GitHub login; anyone else is a namespaced guest. */
export function viewerIdentity(
  login: string | undefined,
  guestID: string | null,
  guestName: string | null,
): ViewerIdentity {
  if (login) {
    return { id: `github:${login.toLowerCase()}`, name: login };
  }

  const id = guestID && GUEST_ID.test(guestID) ? guestID : crypto.randomUUID();

  return { id: `guest:${id}`, name: safeParticipantName(guestName) };
}

export function forwardWithViewer(request: Request, url: URL, login: string | undefined): Request {
  const forwarded = new Request(url, request);
  forwarded.headers.delete(VIEWER_LOGIN_HEADER);

  if (login) {
    forwarded.headers.set(VIEWER_LOGIN_HEADER, login);
  }

  return forwarded;
}

export function viewerLogin(request: Request): string | undefined {
  const login = request.headers.get(VIEWER_LOGIN_HEADER);

  return login && GITHUB_LOGIN.test(login) ? login : undefined;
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
