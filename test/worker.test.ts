import { parseJsonRecord, type JsonRecord } from "@/shared/json-value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import app from "@/http-app";
import * as auth from "@/server/shared-auth";
import type { RoomEnv } from "@/server/opencode";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("/api/health", () => {
  it("reports Railway sandbox config presence without calling Railway", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchImpl);

    const body: unknown = await readHealth(
      env({
        RAILWAY_TOKEN: "railway-project-token",
        RAILWAY_ENVIRONMENT_ID: "railway-environment",
        GITHUB_OAUTH_CLIENT_ID: "client",
        GITHUB_OAUTH_CLIENT_SECRET: "secret",
        GITHUB_SESSION_SECRET: "session-secret",
      }),
    );

    expect(body).toEqual({
      ok: true,
      service: "relay-multiplayer-agent",
      opencodeMode: "live",
      opencodeProvider: "opencode-zen",
      sandboxConfigured: true,
      githubOAuthConfigured: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats a Railway API token as sufficient when the project token is absent", async () => {
    const body: unknown = await readHealth(
      env({
        RAILWAY_TOKEN: undefined,
        RAILWAY_API_TOKEN: "railway-api-token",
        RAILWAY_ENVIRONMENT_ID: "railway-environment",
      }),
    );

    expect(body).toMatchObject({ sandboxConfigured: true });
  });

  it.each([
    ["token", { RAILWAY_TOKEN: undefined, RAILWAY_ENVIRONMENT_ID: "railway-environment" }],
    [
      "environment ID",
      { RAILWAY_TOKEN: "railway-project-token", RAILWAY_ENVIRONMENT_ID: undefined },
    ],
  ] as const)("reports the sandbox as unconfigured without a %s", async (_label, overrides) => {
    const fetchImpl = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchImpl);

    const body: unknown = await readHealth(env(overrides));

    expect(body).toMatchObject({ ok: true, sandboxConfigured: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

async function readHealth(bindings: RoomEnv): Promise<JsonRecord> {
  const response = await app.request("https://relay.test/api/health", {}, bindings);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/application\/json/);

  return parseJsonRecord(await response.json());
}

function env(overrides: Partial<RoomEnv> = {}): RoomEnv {
  return {
    OPENCODE_MODE: "live",
    OPENCODE_PROVIDER: "opencode-zen",
    OPENCODE_MODEL: "opencode/mimo-v2.5-free",
    OPENCODE_ZEN_API_KEY: "zen-test-key",
    CLOUDFLARE_ACCOUNT_ID: "account",
    RAILWAY_ENVIRONMENT_ID: "railway-environment",
    RAILWAY_TOKEN: "railway-project-token",
    ...overrides,
  };
}

describe("/api/deployments", () => {
  it.each([
    ["a wrong secret of the same length", "Bearer hooked!"],
    ["a missing secret", undefined],
  ])("rejects %s", async (_label, authorization) => {
    const response = await app.request(
      "https://relay.test/api/deployments",
      {
        method: "POST",
        headers: authorization ? { Authorization: authorization } : {},
        body: JSON.stringify({ roomID: "room-1", commitSHA: "abc", status: "ready" }),
      },
      env({ RELAY_DEPLOYMENT_WEBHOOK_SECRET: "webhook" }),
    );

    expect(response.status).toBe(401);
  });

  it("accepts the configured secret and goes on to validate the callback", async () => {
    const response = await app.request(
      "https://relay.test/api/deployments",
      { method: "POST", headers: { Authorization: "Bearer webhook" }, body: "{}" },
      env({ RELAY_DEPLOYMENT_WEBHOOK_SECRET: "webhook" }),
    );

    expect(response.status).toBe(400);
  });

  it("rejects an invalid deployment status before looking up a room", async () => {
    const response = await app.request(
      "https://relay.test/api/deployments",
      {
        method: "POST",
        headers: { Authorization: "Bearer webhook", "Content-Type": "application/json" },
        body: JSON.stringify({ roomID: "room-1", commitSHA: "abc", status: "bogus" }),
      },
      env({ RELAY_DEPLOYMENT_WEBHOOK_SECRET: "webhook" }),
    );

    expect(response.status).toBe(400);
    const body: unknown = await response.json();

    expect(parseJsonRecord(body).error).toEqual(expect.stringContaining("status"));
  });
});

interface RoomCreationInput {
  roomID: string;
  creator?: string;
}

interface RoomStub {
  create: (input: RoomCreationInput) => Promise<void>;
}

interface RoomBindings extends RoomEnv {
  AGENT_ROOMS: { getByName: (roomID: string) => RoomStub };
}

const oauth = {
  AUTH_CLIENT_ID: "client",
  AUTH_CLIENT_SECRET: "secret",
  BETTER_AUTH_SECRET: "synthetic",
  BETTER_AUTH_URL: "https://relay.test",
  RELAY_MAINTAINER_SUBS: "aranlucas, Relay-Admin",
};

function roomNamespace(overrides: Partial<RoomEnv>) {
  const create = vi.fn<RoomStub["create"]>();
  const getByName = vi.fn<RoomBindings["AGENT_ROOMS"]["getByName"]>(() => ({ create }));
  const bindings: RoomBindings = { ...env(overrides), AGENT_ROOMS: { getByName } };

  return { create, getByName, bindings };
}

function startThread(bindings: RoomBindings, login?: string, origin = "https://relay.test") {
  const headers = new Headers({ Origin: origin });

  if (bindings.AUTH_CLIENT_ID) {
    vi.spyOn(auth, "signInConfigured").mockReturnValue(true);
    vi.spyOn(auth, "readSignedInViewer").mockResolvedValue(
      login ? { sub: login, name: "display", sessionId: "test" } : undefined,
    );
  }

  return app.request("https://relay.test/api/rooms", { method: "POST", headers }, bindings);
}

describe("POST /api/rooms", () => {
  it("creates a room with an unguessable ID owned by an allowlisted maintainer", async () => {
    const { create, getByName, bindings } = roomNamespace(oauth);
    const response = await startThread(bindings, "Relay-Admin");

    expect(response.status).toBe(201);
    const { roomID } = z.object({ roomID: z.string() }).parse(await response.json());
    expect(roomID).toMatch(/^session-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/);
    expect(getByName).toHaveBeenCalledWith(roomID);
    expect(create).toHaveBeenCalledWith({ roomID, creator: "Relay-Admin" });
  });

  it.each([
    ["a page on another origin", "aranlucas", "https://other.workers.dev", 403],
    ["a signed-out visitor", undefined, "https://relay.test", 401],
    ["a signed-in login outside RELAY_MAINTAINER_SUBS", "octocat", "https://relay.test", 403],
  ])("refuses %s", async (_label, login, origin, status) => {
    const { create, bindings } = roomNamespace(oauth);
    const response = await startThread(bindings, login, origin);

    expect(response.status).toBe(status);
    expect(create).not.toHaveBeenCalled();
  });

  it("fails closed without shared auth or an allowlist", async () => {
    expect((await startThread(roomNamespace({}).bindings)).status).toBe(503);
    expect(
      (
        await startThread(
          roomNamespace({ ...oauth, RELAY_MAINTAINER_SUBS: "" }).bindings,
          "Relay-Admin",
        )
      ).status,
    ).toBe(503);
  });
  it("asks signed-out visitors to sign in", async () => {
    const response = await startThread(roomNamespace(oauth).bindings);

    expect(await response.json()).toEqual({
      error: "Sign in with Sidequest to start a thread",
      signInRequired: true,
    });
  });

  it("treats simulation with a configured sandbox like live mode", async () => {
    const { create, bindings } = roomNamespace({ ...oauth, OPENCODE_MODE: "simulation" });

    expect((await startThread(bindings, "octocat")).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects guest administration away from loopback or alongside legacy settings", async () => {
    const local = {
      OPENCODE_MODE: "simulation",
      RAILWAY_TOKEN: undefined,
      RELAY_SIMULATION_GUEST_ROLE: "maintainer",
    } as const;

    expect((await startThread(roomNamespace(local).bindings)).status).toBe(503);
    const bindings = { ...roomNamespace(local).bindings, RELAY_MAINTAINERS: "legacy" };

    const response = await app.request(
      "http://localhost/api/rooms",
      { method: "POST", headers: { Origin: "http://localhost" } },
      bindings,
    );

    expect(response.status).toBe(503);
  });

  it("lets anyone start a local simulation room without GitHub or a sandbox", async () => {
    const { create, bindings } = roomNamespace({
      OPENCODE_MODE: "simulation",
      RAILWAY_TOKEN: undefined,
    });

    expect((await startThread(bindings)).status).toBe(201);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ creator: undefined }));
  });
});

describe("/api/rooms/:room/local-preview", () => {
  it("is disabled outside local development, even in simulation mode", async () => {
    const response = await app.request(
      "https://relay-multiplayer-agent.example.workers.dev/api/rooms/room-1/local-preview",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previewURL: "https://attacker.example" }),
      },
      env({ OPENCODE_MODE: "simulation" }),
    );

    expect(response.status).toBe(404);
  });
});

it.each(["handoffs", "handoffs/redeem", "revisions/activate"])(
  "requires an origin and live viewer for %s",
  async (path) => {
    const { bindings, getByName } = roomNamespace({});

    const post = (headers: Record<string, string>) =>
      app.request(
        "https://relay.test/api/rooms/test/" + path,
        { method: "POST", headers, body: "{}" },
        bindings,
      );

    expect((await post({})).status).toBe(403);
    expect((await post({ Origin: "https://relay.test" })).status).toBe(401);
    expect(getByName).not.toHaveBeenCalled();
  },
);
