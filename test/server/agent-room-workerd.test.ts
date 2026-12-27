import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, describe, expect, inject, it } from "vitest";
import { z } from "zod";
import { RepositoryWorkspace } from "@/server/workspace";
import { WorkspaceShell } from "@/server/workspace-shell";
import { sessionCookie } from "./fixtures/sign-in";
import { importedWorkspace } from "./fixtures/workspace";
import { parseServerMessage, type ClientMessage, type ServerMessage } from "@/shared/protocol";

describe("room Durable Object runtime", () => {
  it("constructs requests with redirect:error under the pinned compatibility flags", () => {
    // Regression: workerd rejects redirect:"error" at Request construction
    // unless the fetch_redirect_error flag is enabled for the compat date.
    const request = new Request("https://api.cloudflare.com/client/v4/accounts/acct", {
      redirect: "error",
    });

    expect(request.redirect).toBe("error");
  });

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

  it.each(["logged-out", "expired"])(
    "rejects the next socket action for a maintainer whose session is %s",
    async (state) => {
      const roomID = await createRoom("owner");
      const Cookie = await sessionCookie("owner");
      const owner = await participant(roomID, "owner", { Cookie });

      if (state === "expired") {
        await env.AUTH_DB.prepare("UPDATE session SET expiresAt=?")
          .bind(new Date(0).toISOString())
          .run();
      } else {
        await logout(Cookie);
      }

      const closed = new Promise<number>((resolve) => {
        owner.socket.addEventListener("close", (event) => resolve(event.code));
      });

      owner.send({ type: "room.rename", title: "Must not change" });
      expect(await closed).toBe(4000);
    },
  );

  it.each(["action", "broadcast"])(
    "revokes established sockets after allowlist removal on %s",
    async (scenario) => {
      const roomID = await createRoom("owner");
      const owner = await participant(roomID, "owner", { Cookie: await sessionCookie("owner") });
      const first = await participant(roomID, "first", { Cookie: await sessionCookie("first") });
      expect(owner.viewer?.canManage).toBe(true);
      await env.AGENT_ROOMS.getByName(roomID).removeOwner();

      const closed = new Promise<number>((resolve) => {
        owner.socket.addEventListener("close", (event) => resolve(event.code));
      });

      const sender = scenario === "action" ? owner : first;
      sender.send({ type: "room.rename", title: "Changed after removal" });
      expect(await closed).toBe(4000);

      const snapshot = await exports.default.fetch(`http://localhost/api/rooms/${roomID}/ws`, {
        headers: { Cookie: await sessionCookie("first") },
      });

      const state = parseServerMessage(await snapshot.text());

      if (state.type !== "snapshot") {
        throw new Error("Expected a room snapshot");
      }

      expect(state.room?.title === "Changed after removal").toBe(scenario === "broadcast");
      expect(state.participants?.find((p) => p.id === "sidequest:owner")?.role).toBe("contributor");
      expect(
        owner.messages.some(
          (message) => message.type === "room" && message.room.title === "Changed after removal",
        ),
      ).toBe(false);
    },
  );

  it("stops broadcasts to signed-out listeners", async () => {
    const roomID = await createRoom("first");
    const owner = await participant(roomID, "first", { Cookie: await sessionCookie("first") });
    const Cookie = await sessionCookie("second");
    const listener = await participant(roomID, "second", { Cookie });

    await logout(Cookie);

    const closed = new Promise<number>((resolve) => {
      listener.socket.addEventListener("close", (event) => resolve(event.code));
    });

    owner.send({ type: "room.rename", title: "Private update" });
    expect(await closed).toBe(4000);
    expect(
      listener.messages.some(
        (message) => message.type === "room" && message.room.title === "Private update",
      ),
    ).toBe(false);
  });

  it("shares changes with two participants, reconnects persisted events, and redeems a one-time unsent-draft handoff", async () => {
    const roomID = await createRoom("first");
    const first = await participant(roomID, "first", { Cookie: await sessionCookie("first") });
    const second = await participant(roomID, "second", { Cookie: await sessionCookie("second") });
    expect(first.viewer?.participant).toMatchObject({ id: "sidequest:first", role: "maintainer" });
    expect(second.viewer?.participant).toMatchObject({
      id: "sidequest:second",
      role: "contributor",
    });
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
    // Everyone gets a timeline event for it, so a summary has something to link to.
    await waitFor(() => second.messages.some((message) => message.type === "event"));
    const recorded = second.messages.find((message) => message.type === "event")?.event;
    expect(recorded).toMatchObject({
      kind: "system",
      actor: { id: "sidequest:first" },
      payload: { type: "decision" },
    });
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
      "sidequest:first",
      "sidequest:second",
    ]);
    expect(snapshot?.decisions).toContainEqual(
      expect.objectContaining({
        id: recorded?.payload.decisionID,
        text: "Keep this synthetic decision",
      }),
    );
    expect(snapshot?.events).toContainEqual(recorded);

    expect(snapshot?.participants.find((p) => p.id === "sidequest:first")?.role).toBe("maintainer");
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

    const Cookie = await sessionCookie("second");

    const { revision } = z
      .object({ revision: z.object({ id: z.string() }) })
      .parse(await publish.json());

    const spoofed = await exports.default.fetch(
      `http://localhost/api/rooms/${roomID}/revisions/activate`,
      {
        method: "POST",
        headers: { Origin: "http://localhost", Cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ revisionID: revision.id, currentOrigin: previewOrigin }),
      },
    );

    expect(spoofed.status).toBe(400);

    const handoff = await exports.default.fetch(`http://localhost/api/rooms/${roomID}/handoffs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", Cookie },
      body: JSON.stringify({
        participant: { id: "second", name: "second", role: "maintainer" },
        currentOrigin: "http://localhost",
        clientState: {
          draft: "Unsent synthetic draft",
          mobileTab: "brief",
          seen: { seq: 1, at: 5 },
        },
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

    const redeem = (cookie = Cookie) =>
      exports.default.fetch(`http://localhost/api/rooms/${roomID}/handoffs/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: previewOrigin, Cookie: cookie },
        body: JSON.stringify({ token }),
      });

    expect((await redeem(await sessionCookie("first"))).status).toBe(403);
    expect((await redeem("")).status).toBe(403);
    const result = await redeem();
    expect(result.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(result.status).toBe(200);
    expect(result.headers.get("Access-Control-Allow-Origin")).toBe(previewOrigin);
    // The claimed role is ignored.
    expect(await result.json()).toMatchObject({
      roomID,
      participant: { id: "second", role: "contributor" },
      clientState: {
        draft: "Unsent synthetic draft",
        mobileTab: "brief",
        seen: { seq: 1, at: 5 },
      },
    });
    expect((await redeem()).status).toBe(400);
  }, 20_000);

  it("assigns roles on the server and refuses connections it cannot trust", async () => {
    const roomID = await createRoom("owner");

    // A guest cannot claim a role or forge the login header the Worker sets from the session.
    const guest = await participant(roomID, "mallory", {
      "X-Relay-GitHub-Login": "owner",
      "X-Relay-Viewer": JSON.stringify({ sub: "owner", name: "owner", sessionId: "fake" }),
    });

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

it("runs the agent's shell in the Durable Object and keeps its edits after eviction", async () => {
  const stub = env.AGENT_ROOMS.getByName("shell-runtime");

  await runInDurableObject(stub, async (_room, { storage }) => {
    const shell = new WorkspaceShell(importedWorkspace(storage, { "src/a.ts": "const a = 1;\n" }));

    expect(await shell.exec("rg --files | xargs sed -i 's/1/2/' && cat src/a.ts")).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "const a = 2;\n",
    });
    expect((await shell.exec("while true; do :; done")).exitCode).not.toBe(0);
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, (_room, { storage }) => {
    expect(new RepositoryWorkspace(storage).readFile("src/a.ts")).toBe("const a = 2;\n");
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

async function logout(Cookie: string) {
  const response = await exports.default.fetch("http://localhost/api/auth/logout", {
    method: "POST",
    headers: { Cookie, Origin: "http://localhost" },
  });

  expect(response.status).toBe(200);
}
