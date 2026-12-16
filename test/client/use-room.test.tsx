// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useRoom } from "@/client/use-room";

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
