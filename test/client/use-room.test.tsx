// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useRoom } from "@/client/use-room";

const identity = { id: "alice", name: "Alice", role: "maintainer" as const };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("ignores late events from the previous room and cancels pending reconnects on unmount", () => {
  vi.useFakeTimers();
  const sockets: EventTarget[] = [];

  class RoomSocket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
    }

    close() {
      this.dispatchEvent(new Event("close"));
    }
  }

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
