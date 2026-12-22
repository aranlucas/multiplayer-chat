import type { RoomSocket } from "./agent-room-core";

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Keep each listener's messages ordered, including non-stream updates that arrive during a flush. */
export class RoomBroadcasts {
  private readonly pending = new WeakMap<RoomSocket, string[]>();

  enqueue(
    socket: RoomSocket,
    message: string,
    streaming: boolean,
    authorize: () => Promise<boolean>,
  ) {
    const pending = this.pending.get(socket);

    if (pending) {
      pending.push(message);

      return;
    }

    const queue = [message];
    this.pending.set(socket, queue);

    return this.flush(socket, queue, streaming, authorize);
  }

  private async flush(
    socket: RoomSocket,
    queue: string[],
    streaming: boolean,
    authorize: () => Promise<boolean>,
  ) {
    try {
      // Group adjacent fragments before authorizing delivery. Never reuse a previous grant.
      if (streaming) {
        await delay(250);
      }

      const active = await authorize().catch(async () => {
        // One transient D1 error need not force a reconnect and full snapshot.
        await delay(100);

        return authorize();
      });

      if (!active) {
        socket.close(4000, "Rejoin the room");

        return;
      }

      for (const item of queue) {
        socket.send(item);
      }
    } catch {
      socket.close(4000, "Rejoin the room");
    } finally {
      this.pending.delete(socket);
    }
  }
}
