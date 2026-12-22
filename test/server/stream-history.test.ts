import { expect, it } from "vitest";
import { roomContext, TestRoom } from "@test/server/fixtures/room";
import { parseServerMessage } from "@/shared/protocol";

it("keeps the prompt and interleaved parts through a long stream, reconnect and final correction", async () => {
  const { context, database } = roomContext();
  const room = new TestRoom(context);
  room.seed("room-1");
  database.sql.exec(
    "INSERT INTO relay_events (id, kind, created_at, payload_json) VALUES ('first','prompt',1,'{\"text\":\"hello\"}')",
  );
  const identity = { sessionID: "s", assistantMessageID: "m", ordinal: 0 };

  const snapshot = async () => {
    const response = await new TestRoom(context).fetch(new Request("https://relay.test/ws"));
    const message = parseServerMessage(await response.text());

    if (message.type !== "snapshot") {
      throw new Error("Missing snapshot");
    }

    return message.events;
  };

  try {
    for (let i = 0; i < 510; i++) {
      room.nativeEvent({
        type: "opencode",
        event: { type: "session.text.delta", data: { ...identity, delta: "a" } },
      });

      if (i === 1) {
        room.nativeEvent({
          type: "opencode",
          event: { type: "session.reasoning.delta", data: { ...identity, delta: "thinking" } },
        });
      }
    }

    const partial = await snapshot();
    expect(partial).toMatchObject([
      { id: "first" },
      { payload: { event: { data: { delta: "a".repeat(510) } } } },
      { payload: { event: { data: { delta: "thinking" } } } },
    ]);
    room.nativeEvent({
      type: "opencode",
      cursor: "12",
      event: { type: "session.text.ended", data: { ...identity, text: "Corrected." } },
    });
    room.nativeEvent({
      type: "opencode",
      event: { type: "session.reasoning.ended", data: { ...identity, text: "" } },
    });
    room.nativeEvent({
      type: "opencode",
      event: { type: "session.reasoning.ended", data: identity },
    });
    expect(await snapshot()).toMatchObject([
      { id: "first" },
      {
        id: partial[1].id,
        seq: partial[1].seq,
        payload: { event: { type: "session.text.ended", data: { text: "Corrected." } } },
      },
      { payload: { event: { type: "session.reasoning.ended", data: { text: "thinking" } } } },
    ]);
  } finally {
    database.close();
  }
});
