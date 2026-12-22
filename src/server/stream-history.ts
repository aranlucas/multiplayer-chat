import { streamEventID } from "../shared/stream-event";
import { z } from "zod";
import type { JsonRecord } from "../shared/json-value";
import type { RoomSql } from "./storage";

type SequenceRow = { seq: number };

const part = z.object({
  type: z.enum([
    "session.text.delta",
    "session.text.ended",
    "session.reasoning.delta",
    "session.reasoning.ended",
  ]),
  data: z.object({
    sessionID: z.string(),
    assistantMessageID: z.string(),
    ordinal: z.number().int(),
    delta: z.string().optional(),
    text: z.string().optional(),
  }),
});

// The first fragment reserves the part's timeline position. Keep incremental frames on the
// wire, but make a reconnect see the whole prefix even before the SDK commits the final text.
export function recordStreamPart(sql: RoomSql, event: JsonRecord) {
  const parsed = part.safeParse(event);

  if (!parsed.success) {
    return;
  }

  const { type, data } = parsed.data;
  const delta = type.endsWith(".delta");
  const id = streamEventID(type, data);

  const updated = delta
    ? sql.exec<SequenceRow>(
        `UPDATE relay_events SET payload_json = json_set(payload_json, '$.event.data.delta',
        json_extract(payload_json, '$.event.data.delta') || ?)
        WHERE id = ? AND json_extract(payload_json, '$.event.type') = ? RETURNING seq`,
        data.delta ?? "",
        id,
        type,
      )
    : sql.exec<SequenceRow>(
        `UPDATE relay_events SET payload_json = json_set(?, '$.event.data.text',
          coalesce(nullif(?, ''), json_extract(payload_json, '$.event.data.delta'),
                   json_extract(payload_json, '$.event.data.text'), ''))
          WHERE id = ? RETURNING seq`,
        JSON.stringify({ type: "raw", event }),
        data.text ?? null,
        id,
      );

  return { id, delta, seq: updated.toArray()[0]?.seq };
}
