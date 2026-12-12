// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftStorageKey } from "@/client/draft-storage";
import { resolveRelayBootstrap } from "@/client/room-bootstrap";

type StorageEntry = [key: string, value: string];

const roomID = "native-preview-room";

const alice = { id: "alice", name: "Alice", role: "maintainer" };

const bob = { id: "bob", name: "Bob", role: "contributor" };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => vi.unstubAllGlobals());

function enterHandoff(participant: typeof alice, draft: string) {
  window.history.replaceState(
    null,
    "",
    `/r/${roomID}?control=https%3A%2F%2Frelay-multiplayer-agent.aranlucas.workers.dev#handoff=ticket`,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          participant,
          clientState: { draft, selectedID: "shared-event", mobileTab: "brief" },
        }),
      ),
    ),
  );

  return resolveRelayBootstrap();
}

it("persists transferred client state on the destination before a reload", async () => {
  const result = await enterHandoff(alice, "Alice's unsent native Preview draft");
  expect(result.resumeState?.draft).toBe("Alice's unsent native Preview draft");
  expect(window.location.hash).toBe("");
  expect(sessionStorage.getItem(draftStorageKey(result.controlOrigin, roomID, alice.id))).toBe(
    result.resumeState?.draft,
  );
  expect(sessionStorage.getItem(`relay:${roomID}:selected`)).toBe("shared-event");
  expect(sessionStorage.getItem(`relay:${roomID}:mobile-tab`)).toBe("brief");
  expect((await resolveRelayBootstrap()).identity).toEqual(alice);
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
