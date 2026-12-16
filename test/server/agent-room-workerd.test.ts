import { env, exports } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { afterAll, describe, expect, inject, it } from "vitest";
import { z } from "zod";
import { sealGitHubCredential } from "@/server/github-auth";
import { parseServerMessage, type ClientMessage, type ServerMessage } from "@/shared/protocol";

// Matches GITHUB_SESSION_SECRET in fixtures/room-cloudflare.config.ts.
const sessionKey = { GITHUB_SESSION_SECRET: "synthetic-session-secret" };

describe("room Durable Object runtime", () => {
  const sockets: WebSocket[] = [];

  afterAll(() => {
    for (const socket of sockets) {
      socket.close();
    }
  });

  async function participant(roomID: string, id: string, headers: Record<string, string> = {}) {
    const messages: ServerMessage[] = [];
    const response = await connect(roomID, id, headers);

    expect(response.status).toBe(101);
    const socket = response.webSocket;

    if (!socket) {
      throw new Error("Room did not accept the WebSocket upgrade");
    }

    sockets.push(socket);
    socket.addEventListener("message", (event) => {
      messages.push(parseServerMessage(z.string().parse(event.data)));
    });
    socket.accept();
    await waitFor(() => messages.some((message) => message.type === "snapshot"));

    const snapshot = messages.find((message) => message.type === "snapshot");

    return {
      socket,
      messages,
      viewer: snapshot?.type === "snapshot" ? snapshot.viewer : undefined,
      send: (message: ClientMessage) => socket.send(JSON.stringify(message)),
    };
  }

  it("shares changes with two participants, reconnects persisted events, and redeems a one-time unsent-draft handoff", async () => {
    const roomID = await createRoom("first");
    const first = await participant(roomID, "first", { Cookie: await sessionCookie("first") });
    const second = await participant(roomID, "second", { Cookie: await sessionCookie("second") });
    expect(first.viewer?.participant).toMatchObject({ id: "github:first", role: "maintainer" });
    expect(second.viewer?.participant).toMatchObject({ id: "github:second", role: "contributor" });
    first.send({ type: "room.rename", title: "Synthetic collaborative room" });
    await waitFor(() =>
      second.messages.some(
        (message) =>
          message.type === "room" && message.room.title === "Synthetic collaborative room",
      ),
    );
    first.send({ type: "decision.create", text: "Keep this synthetic decision" });
    await waitFor(() =>
      second.messages.some(
        (message) =>
          message.type === "planning" &&
          message.decisions.some((decision) => decision.text === "Keep this synthetic decision"),
      ),
    );
    second.socket.close();
    await evictDurableObject(env.AGENT_ROOMS.getByName(roomID));

    const reconnected = await participant(roomID, "second", {
      Cookie: await sessionCookie("second"),
    });

    const snapshot = reconnected.messages.find((message) => message.type === "snapshot");
    expect(snapshot?.type).toBe("snapshot");
    expect(snapshot?.room).toMatchObject({
      title: "Synthetic collaborative room",
      repository: "aranlucas/multiplayer-chat",
      branch: "main",
    });
    expect(snapshot?.participants.map((person) => person.id).toSorted()).toEqual([
      "github:first",
      "github:second",
    ]);
    expect(snapshot?.decisions).toContainEqual(
      expect.objectContaining({ text: "Keep this synthetic decision" }),
    );

    const previewOrigin = inject("previewOrigin");

    const mismatched = await exports.default.fetch(
      `http://localhost/api/rooms/${roomID}/local-preview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previewURL: previewOrigin, commitSHA: "different-sha" }),
      },
    );

    expect(mismatched.status).toBe(400);
    expect(await mismatched.json()).toEqual({
      error: "Preview commit does not match the published revision",
    });

    const publish = await exports.default.fetch(
      `http://localhost/api/rooms/${roomID}/local-preview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previewURL: previewOrigin, commitSHA: "synthetic-sha" }),
      },
    );

    expect(publish.status).toBe(200);

    const handoff = await exports.default.fetch(`http://localhost/api/rooms/${roomID}/handoffs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        participant: { id: "second", name: "second", role: "maintainer" },
        currentOrigin: "http://localhost",
        clientState: { draft: "Unsent synthetic draft", mobileTab: "brief" },
      }),
    });

    expect(handoff.status).toBe(200);
    const ticket = z.object({ url: z.string() }).parse(await handoff.json());
    const token = new URLSearchParams(new URL(ticket.url).hash.slice(1)).get("handoff");

    const wrongOrigin = await exports.default.fetch(
      `http://localhost/api/rooms/${roomID}/handoffs/redeem`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ token }),
      },
    );

    expect(wrongOrigin.status).toBe(400);
    expect(await wrongOrigin.json()).toEqual({
      error: "Room handoff ticket was issued for another preview",
    });

    const redeem = () =>
      exports.default.fetch(`http://localhost/api/rooms/${roomID}/handoffs/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: previewOrigin },
        body: JSON.stringify({ token }),
      });

    const result = await redeem();
    expect(result.status).toBe(200);
    expect(result.headers.get("Access-Control-Allow-Origin")).toBe(previewOrigin);
    // The claimed role is ignored: a request without a session gets the guest role.
    expect(await result.json()).toMatchObject({
      roomID,
      participant: { id: "second", role: "contributor" },
      clientState: { draft: "Unsent synthetic draft", mobileTab: "brief" },
    });
    expect((await redeem()).status).toBe(400);
  }, 20_000);

  it("assigns roles on the server and refuses connections it cannot trust", async () => {
    const roomID = await createRoom("owner");

    // A guest cannot claim a role or forge the login header the Worker sets from the session.
    const guest = await participant(roomID, "mallory", { "X-Relay-GitHub-Login": "owner" });
    expect(guest.viewer).toMatchObject({
      participant: { id: "guest:mallory", role: "contributor" },
      canManage: false,
    });
    guest.send({ type: "room.rename", title: "Renamed by a guest" });
    await waitFor(() =>
      guest.messages.some(
        (message) =>
          message.type === "error" && message.message === "Only maintainers can rename the room",
      ),
    );

    expect(await refusal("session-never-created")).toBe(4404);
    expect(await refusal(roomID, { Origin: "https://evil.example" })).toBe(4403);

    const preflight = (origin: string) =>
      exports.default.fetch(`http://localhost/api/rooms/${roomID}/handoffs`, {
        method: "OPTIONS",
        headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
      });

    const foreign = await preflight("https://evil.example");
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect((await preflight("http://localhost")).status).toBe(204);
  });
});

async function createRoom(login: string) {
  const response = await exports.default.fetch("http://localhost/api/rooms", {
    method: "POST",
    headers: { Origin: "http://localhost", Cookie: await sessionCookie(login) },
  });

  expect(response.status).toBe(201);

  return z.object({ roomID: z.string() }).parse(await response.json()).roomID;
}

/** Resolves with the close code of a connection the room refused. */
async function refusal(roomID: string, headers: Record<string, string> = {}) {
  const response = await connect(roomID, "visitor", headers);
  const socket = response.webSocket;

  if (!socket) {
    throw new Error("Room did not answer the WebSocket upgrade");
  }

  const closed = new Promise<number>((resolve) => {
    socket.addEventListener("close", (event) => resolve(event.code));
  });

  socket.accept();

  return closed;
}

async function sessionCookie(login: string) {
  const session = await sealGitHubCredential({ accessToken: "synthetic", login }, sessionKey);

  return `relay_github_session=${session}`;
}

// Every connection claims maintainer; only the server's session check may grant it.
function connect(roomID: string, id: string, headers: Record<string, string> = {}) {
  return exports.default.fetch(
    `http://localhost/api/rooms/${roomID}/ws?participant=${id}&name=${id}&role=maintainer`,
    { headers: { Upgrade: "websocket", ...headers } },
  );
}

async function waitFor(condition: () => boolean) {
  const deadline = Date.now() + 5_000;

  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error("Local room did not produce the expected event");
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for the next observation without spinning or racing poll attempts.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}
