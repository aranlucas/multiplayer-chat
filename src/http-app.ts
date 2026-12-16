import {
  beginSignIn,
  handleAuthRequest,
  readSignedInViewer,
  sharedAuth,
  signInConfigured,
  signInConfigurationError,
  SHARED_AUTH_CALLBACK_PATH,
} from "./server/shared-auth";
import { safeReturnTo } from "./server/return-to";
import { z } from "zod";
import { handoffClientStateSchema } from "./shared/handoff";
import { verifyPreview } from "./server/preview-readiness";
import { Hono } from "hono";
import { deploymentStatusSchema, safeParticipantName, safeRoomID } from "./shared/protocol";
import { liveOpenCodeConfigurationError, type WorkerEnv } from "./server/opencode";
import {
  beginGitHubAuthorization,
  clearGitHubSessionCookie,
  completeGitHubAuthorization,
  githubOAuthConfigured,
  readGitHubSession,
} from "./server/github-auth";
import {
  forwardWithViewer,
  maintainerSubs,
  railwaySandboxConfigured,
  rejectedSocket,
  roomCreation,
  roomMode,
  sameHost,
} from "./server/room-access";
import { secretsEqual } from "./server/secret-compare";

interface AppBindings {
  Bindings: WorkerEnv;
  Variables: { handoffSub: string | undefined };
}

// A publication names the workspace revision the maintainer reviewed, so nothing newer is pushed.
const pullRequestInputSchema = z.object({
  title: z.string().optional(),
  body: z.string().optional(),
  workspaceRevision: z.number().int().nonnegative(),
});

// Roles are never accepted from the client; the room derives them from the Relay session.
const handoffInputSchema = z.object({
  participant: z.object({ id: z.string(), name: z.string() }).optional(),
  clientState: handoffClientStateSchema.optional(),
});

const FOREIGN_ORIGIN = "This page cannot use the room";

interface RedeemHandoffInput {
  token?: string;
}

interface ActivateRevisionInput {
  revisionID?: string;
}

interface LocalPreviewInput {
  previewURL?: string;
  commitSHA?: string;
}

const deploymentInputSchema = z.object({
  roomID: z.string().optional(),
  commitSHA: z.string().optional(),
  status: deploymentStatusSchema.optional(),
  previewURL: z.string().optional(),
  provider: z.string().optional(),
  deploymentID: z.string().optional(),
  failure: z.string().optional(),
});

const app = new Hono<AppBindings>();

// Guest administration is only for an isolated local simulation.
app.use("*", async (c, next) => {
  if (
    c.env.RELAY_SIMULATION_GUEST_ROLE === "maintainer" &&
    c.env.OPENCODE_MODE === "simulation" &&
    !railwaySandboxConfigured(c.env) &&
    (!localHostname(new URL(c.req.url).hostname) ||
      "RELAY_MAINTAINERS" in c.env ||
      c.env.AUTH_CLIENT_ID)
  ) {
    return c.json(
      { error: "Guest administration requires loopback simulation without sign-in settings" },
      503,
    );
  }

  await next();
});

app.get("/api/health", (context) => {
  return context.json({
    ok: true,
    service: "relay-multiplayer-agent",
    opencodeMode: context.env.OPENCODE_MODE,
    opencodeProvider: context.env.OPENCODE_PROVIDER,
    opencodeConfigurationError: liveOpenCodeConfigurationError(context.env),
    sandboxConfigured: railwaySandboxConfigured(context.env),
    githubOAuthConfigured: githubOAuthConfigured(context.env),
  });
});

app.get("/api/auth/start", async (c) => {
  if (!signInConfigured(c.env)) {
    return c.json({ error: signInConfigurationError(c.env) }, 503);
  }

  try {
    return await beginSignIn(c.req.raw, c.env, safeReturnTo(c.req.query("return")));
  } catch {
    return c.json({ error: "Sidequest sign-in unavailable" }, 503);
  }
});

app.on("GET", [SHARED_AUTH_CALLBACK_PATH, "/api/auth/error"], async (c) => {
  if (!signInConfigured(c.env)) {
    return c.json({ error: signInConfigurationError(c.env) }, 503);
  }

  try {
    return await handleAuthRequest(c.req.raw, c.env);
  } catch {
    return c.json({ error: "Sidequest callback unavailable" }, 503);
  }
});

app.post("/api/auth/logout", async (c) => {
  if (!sameHost(c.req.header("Origin") ?? "", c.req.url)) {
    return c.json({ error: FOREIGN_ORIGIN }, 403);
  }

  if (!signInConfigured(c.env)) {
    return c.json({ error: signInConfigurationError(c.env) }, 503);
  }

  const response = await sharedAuth(c.env).api.signOut({
    headers: c.req.raw.headers,
    asResponse: true,
  });

  response.headers.append("Set-Cookie", clearGitHubSessionCookie());

  return response;
});

app.get("/api/auth/github/start", async (context) => {
  try {
    const viewer = await readSignedInViewer(context.req.raw, context.env);

    if (!viewer || !maintainerSubs(context.env).has(viewer.sub)) {
      return context.json({ error: "Maintainer sign-in required" }, 403);
    }

    return await beginGitHubAuthorization(context.req.raw, context.env, viewer.sub);
  } catch (error) {
    return context.json({ error: errorMessage(error) }, 503);
  }
});

app.get("/api/auth/github/callback", async (context) => {
  try {
    const viewer = await readSignedInViewer(context.req.raw, context.env);

    if (!viewer || !maintainerSubs(context.env).has(viewer.sub)) {
      return context.json({ error: "Maintainer sign-in required" }, 403);
    }

    return await completeGitHubAuthorization(context.req.raw, context.env, viewer.sub);
  } catch (error) {
    return context.json({ error: errorMessage(error) }, 400);
  }
});

app.get("/api/auth/github/session", async (context) => {
  const viewer = await readSignedInViewer(context.req.raw, context.env);

  const result =
    viewer && maintainerSubs(context.env).has(viewer.sub)
      ? await readGitHubSession(context.req.raw, context.env, viewer.sub)
      : {};

  if (result.setCookie) {
    context.header("Set-Cookie", result.setCookie);
  }

  return context.json({
    configured: githubOAuthConfigured(context.env),
    authenticated: Boolean(result.session),
    user: result.session
      ? { login: result.session.login, avatarURL: result.session.avatarURL }
      : undefined,
  });
});

app.post("/api/auth/github/logout", (context) => {
  context.header("Set-Cookie", clearGitHubSessionCookie());

  return context.json({ ok: true });
});

// Rooms are created explicitly with an unguessable ID. Visiting an unknown room never creates one.
app.post("/api/rooms", async (context) => {
  if (!sameHost(context.req.header("Origin") ?? "", context.req.url)) {
    return context.json({ error: "Starting a thread requires a same-origin request" }, 403);
  }

  const viewer = await readSignedInViewer(context.req.raw, context.env);
  const creation = roomCreation(context.env, viewer?.sub);

  if (!creation.allowed) {
    return context.json(
      { error: creation.error, signInRequired: creation.status === 401 },
      creation.status,
    );
  }

  const roomID = `session-${crypto.randomUUID()}`;
  await context.env.AGENT_ROOMS.getByName(roomID).create({ roomID, creator: creation.creator });

  return context.json({ roomID }, 201);
});

app.post("/api/rooms/:room/pull-requests", async (context) => {
  if (!sameHost(context.req.header("Origin") ?? "", context.req.url)) {
    return context.json({ error: "Pull request creation requires a same-origin request" }, 403);
  }

  const viewer = await readSignedInViewer(context.req.raw, context.env);

  if (!viewer) {
    return context.json({ error: "Sign in with Sidequest" }, 401);
  }

  if (!maintainerSubs(context.env).has(viewer.sub)) {
    return context.json({ error: "Maintainer required" }, 403);
  }

  const auth = await readGitHubSession(context.req.raw, context.env, viewer.sub);

  if (!auth.session) {
    return context.json({ error: "Connect GitHub before creating a pull request" }, 401);
  }

  if (auth.setCookie) {
    context.header("Set-Cookie", auth.setCookie);
  }

  const input = pullRequestInputSchema.safeParse(await context.req.json().catch(() => null));

  if (!input.success) {
    return context.json(
      { error: "Choose the changes to publish: reload the room and confirm the push again" },
      400,
    );
  }

  try {
    const roomID = safeRoomID(context.req.param("room"));
    const stub = context.env.AGENT_ROOMS.getByName(roomID);

    if (!(await stub.initialize(roomID))) {
      return context.json({ error: "Room not found" }, 404);
    }

    const pullRequest = await stub.createPullRequest({
      sub: viewer.sub,
      accessToken: auth.session.accessToken,
      login: auth.session.login,
      workspaceRevision: input.data.workspaceRevision,
      title: input.data.title,
      body: input.data.body,
    });

    return context.json({ pullRequest });
  } catch (error) {
    return context.json({ error: errorMessage(error) }, 400);
  }
});

app.on(
  "POST",
  [
    "/api/rooms/:room/handoffs",
    "/api/rooms/:room/handoffs/redeem",
    "/api/rooms/:room/revisions/activate",
  ],
  async (context, next) => {
    const roomID = safeRoomID(context.req.param("room"));

    if (!(await handoffOriginAllowed(context.req.raw, roomID, context.env))) {
      return context.json({ error: FOREIGN_ORIGIN }, 403);
    }

    const viewer = await readSignedInViewer(context.req.raw, context.env);

    if (roomMode(context.env, roomID).restricted && !viewer) {
      return handoffCors(context.req.raw, context.json({ error: "Sign in with Sidequest" }, 401));
    }

    context.set("handoffSub", viewer?.sub);
    await next();
  },
);

app.options("/api/rooms/:room/handoffs", (context) =>
  handoffPreflight(context.req.raw, context.req.param("room"), context.env),
);

app.post("/api/rooms/:room/handoffs", async (context) => {
  const roomID = safeRoomID(context.req.param("room"));

  try {
    const input = handoffInputSchema.parse(await context.req.json());

    if (!input.participant?.id || !input.participant.name) {
      throw new Error("Participant identity is required");
    }

    const stub = context.env.AGENT_ROOMS.getByName(roomID);

    if (!(await stub.initialize(roomID))) {
      return handoffCors(context.req.raw, context.json({ error: "Room not found" }, 404));
    }

    const handoff = await stub.createHandoff({
      participant: {
        id: input.participant.id,
        name: safeParticipantName(input.participant.name),
      },
      sub: context.get("handoffSub"),
      clientState: input.clientState,
      currentOrigin: context.req.header("Origin") ?? new URL(context.req.url).origin,
      controlOrigin: new URL(context.req.url).origin,
    });

    return handoffCors(context.req.raw, context.json(handoff));
  } catch (error) {
    return handoffCors(context.req.raw, context.json({ error: errorMessage(error) }, 400));
  }
});

app.options("/api/rooms/:room/handoffs/redeem", (context) =>
  handoffPreflight(context.req.raw, context.req.param("room"), context.env),
);

app.post("/api/rooms/:room/handoffs/redeem", async (context) => {
  const roomID = safeRoomID(context.req.param("room"));

  try {
    const input = await context.req.json<RedeemHandoffInput>();

    if (!input.token) {
      throw new Error("Room handoff ticket is required");
    }

    const stub = context.env.AGENT_ROOMS.getByName(roomID);

    if (!(await stub.initialize(roomID))) {
      return handoffCors(context.req.raw, context.json({ error: "Room not found" }, 404));
    }

    const result = await stub.redeemHandoff({
      token: input.token,
      sub: context.get("handoffSub"),
      targetOrigin: context.req.header("Origin") ?? new URL(context.req.url).origin,
    });

    if (!result) {
      return handoffCors(
        context.req.raw,
        context.json({ error: "Handoff belongs to another participant" }, 403),
      );
    }

    return handoffCors(context.req.raw, context.json(result));
  } catch (error) {
    return handoffCors(context.req.raw, context.json({ error: errorMessage(error) }, 400));
  }
});

app.options("/api/rooms/:room/revisions/activate", (context) =>
  handoffPreflight(context.req.raw, context.req.param("room"), context.env),
);

app.post("/api/rooms/:room/revisions/activate", async (context) => {
  const roomID = safeRoomID(context.req.param("room"));

  try {
    const input = await context.req.json<ActivateRevisionInput>();

    if (!input.revisionID) {
      throw new Error("Room revision is required");
    }

    const stub = context.env.AGENT_ROOMS.getByName(roomID);

    if (!(await stub.initialize(roomID))) {
      return handoffCors(context.req.raw, context.json({ error: "Room not found" }, 404));
    }

    const revision = await stub.activateRevision({
      revisionID: input.revisionID,
      currentOrigin: context.req.header("Origin") ?? new URL(context.req.url).origin,
    });

    return handoffCors(context.req.raw, context.json({ revision }));
  } catch (error) {
    return handoffCors(context.req.raw, context.json({ error: errorMessage(error) }, 400));
  }
});

// Registering a preview moves every participant to it, so only local development may do it.
app.post("/api/rooms/:room/local-preview", async (context) => {
  if (!localHostname(new URL(context.req.url).hostname)) {
    return context.json({ error: "Local previews are disabled" }, 404);
  }

  try {
    const roomID = safeRoomID(context.req.param("room"));

    const input = await context.req.json<LocalPreviewInput>();

    if (!input.previewURL) {
      throw new Error("Preview URL is required");
    }

    await verifyPreview(input.previewURL, input.commitSHA);
    const stub = context.env.AGENT_ROOMS.getByName(roomID);

    if (!(await stub.initialize(roomID))) {
      return context.json({ error: "Room not found" }, 404);
    }

    return context.json({
      revision: await stub.createLocalPreview({
        previewURL: input.previewURL,
        commitSHA: input.commitSHA,
      }),
    });
  } catch (error) {
    return context.json({ error: errorMessage(error) }, 400);
  }
});

app.post("/api/deployments", async (context) => {
  const expected = context.env.RELAY_DEPLOYMENT_WEBHOOK_SECRET;

  if (
    !expected ||
    !(await secretsEqual(context.req.header("Authorization") ?? "", `Bearer ${expected}`))
  ) {
    return context.json({ error: "Unauthorized deployment callback" }, 401);
  }

  try {
    const input = deploymentInputSchema.parse(await context.req.json());

    if (!input.roomID || !input.commitSHA || !input.status) {
      throw new Error("Room, commit, and deployment status are required");
    }

    if (input.status === "ready") {
      if (!input.previewURL) {
        throw new Error("A ready deployment requires a preview URL");
      }

      await verifyPreview(input.previewURL, input.commitSHA);
    }

    const roomID = safeRoomID(input.roomID);
    const stub = context.env.AGENT_ROOMS.getByName(roomID);

    if (!(await stub.initialize(roomID))) {
      return context.json({ error: "Room not found" }, 404);
    }

    return context.json({
      revision: await stub.recordDeployment({
        commitSHA: input.commitSHA,
        status: input.status,
        previewURL: input.previewURL,
        provider: input.provider,
        deploymentID: input.deploymentID,
        failure: input.failure,
      }),
    });
  } catch (error) {
    return context.json({ error: errorMessage(error) }, 400);
  }
});

app.all("/api/rooms/:room/*", async (context) => {
  const roomID = safeRoomID(context.req.param("room"));
  const url = new URL(context.req.url);
  const upgrade = context.req.header("Upgrade")?.toLowerCase() === "websocket";

  if (url.searchParams.has("name")) {
    url.searchParams.set("name", safeParticipantName(url.searchParams.get("name")));
  }

  const stub = context.env.AGENT_ROOMS.getByName(roomID);

  if (!(await stub.initialize(roomID))) {
    return upgrade
      ? rejectedSocket(4404, "Room not found")
      : context.json({ error: "Room not found" }, 404);
  }

  const viewer = await readSignedInViewer(context.req.raw, context.env);

  return stub.fetch(forwardWithViewer(context.req.raw, url, viewer));
});

app.all("*", (context) => context.env.ASSETS.fetch(context.req.raw));

export default app;

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Request failed";
}

function localHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".localhost");
}

/** Relay itself, or a verified preview of this room, may hand participants off. */
function handoffOriginAllowed(request: Request, roomID: string, env: WorkerEnv): Promise<boolean> {
  const origin = request.headers.get("Origin");

  if (!origin || origin === "null") {
    return Promise.resolve(false);
  }

  if (
    origin === new URL(request.url).origin ||
    (localHostname(new URL(request.url).hostname) && sameHost(origin, request.url))
  ) {
    return Promise.resolve(true);
  }

  return env.AGENT_ROOMS.getByName(roomID).allowsOrigin(origin);
}

async function handoffPreflight(request: Request, room: string, env: WorkerEnv) {
  return (await handoffOriginAllowed(request, safeRoomID(room), env))
    ? handoffCors(request, new Response(null, { status: 204 }))
    : new Response(null, { status: 403 });
}

function handoffCors(request: Request, response: Response): Response {
  const origin = request.headers.get("Origin");

  if (!origin) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Vary", "Origin");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
