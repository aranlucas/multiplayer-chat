import { afterEach, expect, it } from "vitest";
import type { RoomSocket } from "@/server/agent-room-core";
import { parseServerMessage, type Participant } from "@/shared/protocol";
import { roomContext, TestRoom } from "@test/server/fixtures/room";

type Actor = Pick<Participant, "id" | "name" | "role" | "color">;

const alice: Actor = { id: "guest:alice", name: "Alice", role: "contributor", color: "blue" };
const bob: Actor = { id: "guest:bob", name: "Bob", role: "contributor", color: "green" };
const databases: ReturnType<typeof roomContext>["database"][] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function tab(participant: Actor) {
  const online: string[][] = [];

  const socket: RoomSocket = {
    close: () => {},
    serializeAttachment: () => {},
    deserializeAttachment: () => ({ participant, admitted: "sidequest" }),
    send: (message: string) => {
      const received = parseServerMessage(message);

      if (received.type === "presence") {
        online.push(received.participants.filter((p) => p.online).map((p) => p.name));
      }
    },
  };

  return { socket, online };
}

it("shows someone as away when their last tab closes, while the runtime still lists its socket", async () => {
  const [watching, first, second] = [tab(alice), tab(bob), tab(bob)];
  const sockets = [watching.socket, first.socket, second.socket];
  const { context, database } = roomContext("room-1", sockets);
  databases.push(database);
  const room = new TestRoom(context);
  room.seed("room-1");
  room.join(alice);
  room.join(bob);

  await room.webSocketClose(first.socket);
  expect(watching.online.at(-1)?.toSorted()).toEqual(["Alice", "Bob"]);

  // The runtime drops a socket from the list only after its close handler has returned.
  sockets.splice(sockets.indexOf(first.socket), 1);
  await room.webSocketClose(second.socket);
  expect(watching.online.at(-1)).toEqual(["Alice"]);
});
