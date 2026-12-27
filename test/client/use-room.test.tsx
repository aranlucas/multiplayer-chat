// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useRoom } from "@/client/use-room";
import { idleRoom } from "@test/client/fixtures/room";

const identity = { id: "alice", name: "Alice", role: "maintainer" as const };

const sockets: RoomSocket[] = [];

class RoomSocket extends EventTarget {
  constructor(readonly url: URL) {
    super();
    sockets.push(this);
  }

  close() {
    this.dispatchEvent(new Event("close"));
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sockets.length = 0;
});

it("stops reconnecting when the room refuses the connection, and never sends a role", () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", RoomSocket);

  const { result } = renderHook(() => useRoom("live-room", identity));

  expect(sockets[0]?.url.searchParams.has("role")).toBe(false);
  act(() => {
    sockets[0].dispatchEvent(
      new CloseEvent("close", { code: 4401, reason: "Sign in with GitHub to join this live room" }),
    );
    vi.runAllTimers();
  });
  expect(result.current.state.rejection).toEqual({
    reason: "sign-in-required",
    message: "Sign in with GitHub to join this live room",
  });
  expect(sockets).toHaveLength(1);
});

it("ignores late events from the previous room and cancels pending reconnects on unmount", () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", RoomSocket);

  const { result, rerender, unmount } = renderHook((room: string) => useRoom(room, identity), {
    initialProps: "first",
  });

  rerender("second");

  act(() => {
    sockets[1].dispatchEvent(new Event("open"));
    sockets[0].dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "error", message: "Obsolete room error" }),
      }),
    );
    sockets[0].dispatchEvent(new Event("close"));
  });
  expect(result.current.state.connection).toBe("connected");
  expect(result.current.state.error).toBeUndefined();

  act(() => {
    sockets[1].dispatchEvent(new Event("close"));
  });
  expect(result.current.state.connection).toBe("reconnecting");
  unmount();
  vi.runAllTimers();
  expect(sockets).toHaveLength(2);
});

it("is in sync only once the connection's own snapshot arrives, and knows if history was cut", () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", RoomSocket);
  const { result } = renderHook(() => useRoom("busy-room", identity));

  function receiveSnapshot(socket: RoomSocket, firstSeq: number) {
    act(() => {
      socket.dispatchEvent(new Event("open"));
    });
    expect(result.current.state).toMatchObject({ connection: "connected", synced: false });

    const events = Array.from({ length: 500 }, (_, index) => ({
      seq: firstSeq + index,
      id: `event-${firstSeq + index}`,
      kind: "system",
      createdAt: 1,
      payload: { type: "note" },
    }));

    const { models, participants, permissions, queue, brief, decisions } = result.current.state;

    const room = idleRoom({ id: "busy-room", title: "Busy" });

    act(() => {
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "snapshot",
            room,
            models,
            participants,
            events,
            permissions,
            queue,
            brief,
            decisions,
          }),
        }),
      );
    });
  }

  receiveSnapshot(sockets[0], 1);
  expect(result.current.state).toMatchObject({ synced: true, olderEvents: false });

  act(() => {
    sockets[0].dispatchEvent(new Event("close"));
  });
  expect(result.current.state.synced).toBe(false);
  act(() => {
    vi.runAllTimers();
  });
  receiveSnapshot(sockets[1], 2);
  expect(result.current.state).toMatchObject({ synced: true, olderEvents: true });
});

it("clears an earlier room error on acknowledgement and treats repeated failures as new attempts", () => {
  vi.stubGlobal("WebSocket", RoomSocket);
  const { result } = renderHook(() => useRoom("live-room", identity));
  const socket = sockets[0];

  const fail = () =>
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "error", message: "Answer rejected" }),
      }),
    );

  act(() => {
    sockets[0].dispatchEvent(new Event("open"));
    fail();
  });
  const attempt = result.current.state.questionReset;
  expect(result.current.state.error).toBe("Answer rejected");
  act(() => {
    fail();
  });
  expect(result.current.state.questionReset).not.toBe(attempt);
  act(() => {
    sockets[0].dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ type: "ack" }) }),
    );
  });
  expect(result.current.state.error).toBeUndefined();
});
