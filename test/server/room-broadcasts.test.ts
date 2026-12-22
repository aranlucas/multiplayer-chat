import { afterEach, expect, it, vi } from "vitest";
import { RoomBroadcasts } from "@/server/room-broadcasts";

afterEach(() => {
  vi.useRealTimers();
});

it("checks a stream batch at delivery, preserves order and never caches a grant", async () => {
  vi.useFakeTimers();

  const socket = {
    send: vi.fn(),
    close: vi.fn(),
    serializeAttachment: vi.fn(),
    deserializeAttachment: vi.fn(),
  };

  const broadcasts = new RoomBroadcasts();
  const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  const flush = broadcasts.enqueue(socket, "start", true, authorize);
  await vi.advanceTimersByTimeAsync(100);
  await broadcasts.enqueue(socket, "end", false, authorize);
  expect(authorize).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  await flush;
  expect(socket.send.mock.calls).toEqual([["start"], ["end"]]);
  await broadcasts.enqueue(socket, "private", false, authorize);
  expect(socket.close).toHaveBeenCalledWith(4000, "Rejoin the room");
  expect(socket.send).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  "holds messages until a transient session read is retried (active %s)",
  async (active) => {
    vi.useFakeTimers();

    const socket = {
      send: vi.fn(),
      close: vi.fn(),
      serializeAttachment: vi.fn(),
      deserializeAttachment: vi.fn(),
    };

    const authorize = vi
      .fn()
      .mockRejectedValueOnce(new Error("D1 unavailable"))
      .mockResolvedValue(active);

    const flush = new RoomBroadcasts().enqueue(socket, "private", false, authorize);
    await vi.runAllTimersAsync();
    await flush;
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(socket.send).toHaveBeenCalledTimes(active ? 1 : 0);
    expect(socket.close).toHaveBeenCalledTimes(active ? 0 : 1);
  },
);
