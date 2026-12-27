// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftStorageKey } from "@/client/draft-storage";
import { readSeen, seenStorageKey } from "@/client/catch-up-session";
import { createThread, resolveRelayBootstrap, signOut } from "@/client/room-bootstrap";

type StorageEntry = [key: string, value: string];

const roomID = "native-preview-room";

const alice = { id: "alice", name: "Alice", role: "maintainer" };

const bob = { id: "bob", name: "Bob", role: "contributor" };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => vi.unstubAllGlobals());

const control = "https://relay.lucasarango.space";

function enterHandoff(participant: typeof alice, draft: string, controlOrigin = control) {
  window.history.replaceState(
    null,
    "",
    `/r/${roomID}?control=${encodeURIComponent(controlOrigin)}#handoff=ticket`,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);

      if (url.endsWith("/__relay/ready")) {
        return Promise.resolve(Response.json({ ready: true, controlPlaneOrigin: control }));
      }

      return Promise.resolve(
        new Response(
          JSON.stringify({
            participant,
            clientState: {
              draft,
              selectedID: "shared-event",
              mobileTab: "brief",
              seen: { seq: 4, at: 40 },
            },
          }),
        ),
      );
    }),
  );

  return resolveRelayBootstrap();
}

it("persists transferred client state on the destination before a reload", async () => {
  const result = await enterHandoff(alice, "Alice's unsent native Preview draft");
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining("/handoffs/redeem"),
    expect.objectContaining({ credentials: "include" }),
  );
  expect(result.resumeState?.draft).toBe("Alice's unsent native Preview draft");
  expect(window.location.hash).toBe("");
  expect(sessionStorage.getItem(draftStorageKey(result.controlOrigin, roomID, alice.id))).toBe(
    result.resumeState?.draft,
  );
  expect(sessionStorage.getItem(`relay:${roomID}:selected`)).toBe("shared-event");
  expect(sessionStorage.getItem(`relay:${roomID}:mobile-tab`)).toBe("brief");
  expect(readSeen(seenStorageKey(result.controlOrigin, roomID, alice.id))).toEqual({
    seq: 4,
    at: 40,
  });
  expect((await resolveRelayBootstrap()).identity).toEqual(alice);
});

it("refuses a control origin the room's readiness endpoint does not vouch for", async () => {
  const result = await enterHandoff(alice, "Alice's draft", "https://evil.example");

  const requested = vi
    .mocked(fetch)
    .mock.calls.map(([input]) => String(input instanceof Request ? input.url : input));

  expect(result.controlOrigin).toBe(window.location.origin);
  expect(requested.some((url) => url.includes("evil.example"))).toBe(false);
});

it("keeps each tab's participant when another tab redeems a handoff on the same origin", async () => {
  await enterHandoff(alice, "Alice's draft");
  const aliceSession: StorageEntry[] = [];

  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index);
    const value = key === null ? null : sessionStorage.getItem(key);

    if (key !== null && value !== null) {
      aliceSession.push([key, value]);
    }
  }

  // Tabs share localStorage, but each has its own sessionStorage.
  sessionStorage.clear();
  await enterHandoff(bob, "Bob's draft");
  expect((await resolveRelayBootstrap()).identity).toEqual(bob);

  sessionStorage.clear();

  for (const [key, value] of aliceSession) {
    sessionStorage.setItem(key, value);
  }

  expect((await resolveRelayBootstrap()).identity).toEqual(alice);
});

it("honors an explicit name change and restores the original participant on return", async () => {
  await enterHandoff(alice, "Alice's draft");
  window.history.replaceState(null, "", `/r/${roomID}?name=Bob`);
  const switched = await resolveRelayBootstrap();
  expect(switched.identity.name).toBe("Bob");
  expect(switched.identity.id).not.toBe(alice.id);

  window.history.replaceState(null, "", `/r/${roomID}?name=Alice`);
  expect((await resolveRelayBootstrap()).identity).toEqual(alice);
});

it("retains the existing identity fallback when tab storage is malformed", async () => {
  await enterHandoff(alice, "Alice's draft");
  sessionStorage.setItem(`relay:${roomID}:identity`, "invalid JSON");
  expect((await resolveRelayBootstrap()).identity).toEqual(alice);
});

it("assigns independent same-name visitors distinct identities and preserves reload identity", async () => {
  window.history.replaceState(null, "", `/r/${roomID}?name=Alice`);
  const first = (await resolveRelayBootstrap()).identity;
  expect((await resolveRelayBootstrap()).identity).toEqual(first);
  localStorage.clear();
  sessionStorage.clear();
  const second = (await resolveRelayBootstrap()).identity;
  expect(second.name).toBe(first.name);
  expect(second.id).not.toBe(first.id);
  expect((await resolveRelayBootstrap()).identity).toEqual(second);
});

it.each([
  [Response.json({ error: "Ticket expired" }, { status: 410 }), "Ticket expired"],
  [new Response("Bad gateway", { status: 502 }), "Unable to enter the deployed room"],
] as const)(
  "surfaces a handoff redemption failure and keeps the ticket for retry %#",
  async (response, message) => {
    window.history.replaceState(null, "", `/r/${roomID}#handoff=ticket`);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(resolveRelayBootstrap()).rejects.toThrow(message);
    expect(window.location.hash).toBe("#handoff=ticket");
  },
);

describe("starting a thread", () => {
  it("asks the server for a room and opens the ID it returns", async () => {
    window.history.replaceState(null, "", "/?name=Alice");

    const fetcher = vi
      .fn()
      .mockResolvedValue(Response.json({ roomID: "session-1" }, { status: 201 }));

    vi.stubGlobal("fetch", fetcher);
    const navigate = vi.fn();

    await createThread(window.location.origin, navigate);

    expect(fetcher).toHaveBeenCalledWith("/api/rooms", expect.objectContaining({ method: "POST" }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/r/session-1?name=Alice");
  });

  it("sends a signed-out visitor through Sidequest sign-in and back", async () => {
    window.history.replaceState(null, "", "/r/reconnect-loop");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error: "Sign in" }, { status: 401 })),
    );
    const navigate = vi.fn();

    await createThread(window.location.origin, navigate);

    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      "/api/auth/start?return=%2Fr%2Freconnect-loop",
    );
  });

  it("surfaces a refusal without opening a room", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ error: "@octocat cannot start live rooms" }, { status: 403 }),
        ),
    );
    const navigate = vi.fn();

    await expect(createThread(window.location.origin, navigate)).rejects.toThrow(
      "@octocat cannot start live rooms",
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it("sends preview visitors back to Relay to start a thread", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const navigate = vi.fn();

    await createThread("https://relay.lucasarango.space", navigate);

    expect(navigate).toHaveBeenCalledExactlyOnceWith("https://relay.lucasarango.space/");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("signing out", () => {
  it("ends the Relay session and returns to the front page", async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ success: true }));
    vi.stubGlobal("fetch", fetcher);
    const navigate = vi.fn();

    await signOut(navigate);

    expect(fetcher).toHaveBeenCalledWith(
      "/api/auth/logout",
      expect.objectContaining({ method: "POST" }),
    );
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("stays put and explains when the session could not be ended", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error: "Try again" }, { status: 503 })),
    );
    const navigate = vi.fn();

    await expect(signOut(navigate)).rejects.toThrow("Try again");
    expect(navigate).not.toHaveBeenCalled();
  });
});
