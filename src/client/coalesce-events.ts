import { streamEventID } from "../shared/stream-event";
import { z } from "zod";
import { jsonRecord, jsonValueSchema, type JsonRecord, type JsonValue } from "../shared/json-value";
import { textValue } from "../shared/text-value";
import type { TimelineEvent } from "../shared/protocol";

/** A transcript row. Rows merged from several stored events keep the first one's position. */
export interface RoomEvent extends TimelineEvent {
  /** The newest stored event merged into this row, when it is not the first one. */
  through?: EventMark;
  /** The room's own IDs for the events in this row, when the row's ID is not one of them. */
  storedIDs?: string[];
}

export interface EventMark {
  seq: number;
  at: number;
}

export function eventMark(event: RoomEvent): EventMark {
  return event.through ?? { seq: event.seq, at: event.createdAt };
}

function laterMark(existing: RoomEvent, incoming: RoomEvent): EventMark | undefined {
  const mark = eventMark(incoming);

  return mark.seq > eventMark(existing).seq ? mark : existing.through;
}

/** A snapshot's events carry the IDs they are stored under, whatever the room's age. */
export function snapshotRows(events: TimelineEvent[]): RoomEvent[] {
  return coalesceTimelineEvents(events.map((event) => ({ ...event, storedIDs: [event.id] })));
}

/** The ID the room knows a row by. Absent when that row is not loaded. */
export function storedEventID(events: RoomEvent[], rowID: string | undefined): string | undefined {
  const row = events.find((event) => event.id === rowID);

  return row?.storedIDs?.[0] ?? row?.id;
}

/** The row showing a stored event, which may have been merged into it. */
export function rowContaining(events: RoomEvent[], storedID: string): RoomEvent | undefined {
  return events.find((event) => (event.storedIDs ?? [event.id]).includes(storedID));
}

function mergeStoredIDs(
  existing: RoomEvent | undefined,
  event: RoomEvent,
  liveID = event.id,
): string[] {
  return [...new Set([...(existing?.storedIDs ?? []), ...(event.storedIDs ?? [liveID])])];
}

const STREAM_TYPES = new Set(["session.reasoning.delta", "session.text.delta"]);

const STREAM_BOUNDARIES = new Set([
  "session.reasoning.started",
  "session.reasoning.ended",
  "session.text.started",
  "session.text.ended",
]);

// Rows this module has already merged. Passing one through unchanged keeps its identity, so a
// streamed token only re-renders the row it belongs to.
const mergedRows = new WeakSet<RoomEvent>();

function mergedRow(row: RoomEvent): RoomEvent {
  mergedRows.add(row);

  return row;
}

export function coalesceTimelineEvents(events: RoomEvent[]): RoomEvent[] {
  const result: RoomEvent[] = [];
  const streams = new Map<string, number>();
  const tools = new Map<string, number>();
  const forms = new Map<string, number>();

  for (const event of events.toSorted((left, right) => left.seq - right.seq)) {
    const raw = rawEvent(event);

    if (!raw) {
      result.push(event);
      continue;
    }

    const type = textValue(raw.type ?? "");
    const data = asRecord(raw.data);

    if (type.startsWith("form.")) {
      mergeFormLifecycle(result, forms, event, type, data);
      continue;
    }

    if (type.startsWith("session.tool.")) {
      mergeToolLifecycle(result, tools, event, type, data);
      continue;
    }

    if (STREAM_TYPES.has(type)) {
      mergeStream(
        result,
        streams,
        event,
        type,
        data,
        textValue(data.delta ?? ""),
        data.streaming !== false,
      );
      continue;
    }

    if (type === "session.reasoning.ended" || type === "session.text.ended") {
      const deltaType = type.replace(".ended", ".delta");
      mergeStream(result, streams, event, deltaType, data, textValue(data.text ?? ""), false, true);
      continue;
    }

    if (STREAM_BOUNDARIES.has(type)) {
      continue;
    }

    result.push(event);
  }

  return result;
}

function mergeFormLifecycle(
  result: RoomEvent[],
  forms: Map<string, number>,
  event: RoomEvent,
  type: string,
  data: JsonRecord,
) {
  const incomingForm = asRecord(data.form);
  const id = textValue(incomingForm.id ?? data.id ?? event.id);
  const existingIndex = forms.get(id);

  if (existingIndex === undefined && mergedRows.has(event)) {
    forms.set(id, result.length);
    result.push(event);

    return;
  }

  const existing = existingIndex === undefined ? undefined : result[existingIndex];
  const existingRaw = existing ? rawEvent(existing) : undefined;
  const existingData = asRecord(existingRaw?.data);
  const form = Object.keys(incomingForm).length > 0 ? incomingForm : existingData.form;

  const merged: RoomEvent = {
    ...(existing ?? event),
    id: `form:${id}`,
    storedIDs: mergeStoredIDs(existing, event),
    payload: {
      type: "raw",
      event: {
        ...rawEvent(existing ?? event),
        type,
        data: { ...existingData, ...data, form },
      },
    },
  };

  if (existingIndex === undefined) {
    forms.set(id, result.length);
    result.push(mergedRow(merged));

    return;
  }

  result[existingIndex] = mergedRow(
    existing ? { ...merged, through: laterMark(existing, event) } : merged,
  );
}

function mergeToolLifecycle(
  result: RoomEvent[],
  tools: Map<string, number>,
  event: RoomEvent,
  type: string,
  data: JsonRecord,
) {
  const key = toolKey(event, data);
  const existingIndex = tools.get(key);

  if (existingIndex === undefined && mergedRows.has(event)) {
    tools.set(key, result.length);
    result.push(event);

    return;
  }

  const existing = existingIndex === undefined ? undefined : result[existingIndex];
  const existingRaw = existing ? rawEvent(existing) : undefined;
  const existingData = asRecord(existingRaw?.data);

  const tool = textValue(
    data.tool ?? data.name ?? existingData.tool ?? existingData.name ?? "tool call",
  );

  const parsedInput = data.input ?? parseToolInput(data.text) ?? existingData.input ?? {};

  const finalType =
    type === "session.tool.success" || type === "session.tool.failed"
      ? type
      : "session.tool.called";

  const mergedData = {
    ...existingData,
    ...data,
    id: data.id ?? existingData.id ?? key,
    tool,
    input: parsedInput,
  };

  const merged = {
    ...toolEvent(existing ?? event, key, finalType, mergedData),
    storedIDs: mergeStoredIDs(existing, event),
  };

  if (existingIndex === undefined) {
    tools.set(key, result.length);
    result.push(mergedRow(merged));

    return;
  }

  result[existingIndex] = mergedRow(
    existing ? { ...merged, through: laterMark(existing, event) } : merged,
  );
}

function toolEvent(source: RoomEvent, key: string, type: string, data: JsonRecord): RoomEvent {
  const raw = rawEvent(source) ?? {};

  return {
    ...source,
    id: `tool:${key}`,
    payload: {
      type: "raw",
      event: { ...raw, type, data },
    },
  };
}

function toolKey(event: RoomEvent, data: JsonRecord): string {
  return [
    data.sessionID ?? "session",
    data.assistantMessageID ?? "message",
    data.callID ?? data.id ?? event.id,
  ]
    .map(String)
    .join(":");
}

function parseToolInput(value: JsonValue | undefined): JsonValue | undefined {
  const text = z.string().safeParse(value);

  if (!text.success || text.data.length === 0) {
    return undefined;
  }

  try {
    return jsonValueSchema.parse(JSON.parse(text.data));
  } catch {
    return undefined;
  }
}

function mergeStream(
  result: RoomEvent[],
  streams: Map<string, number>,
  event: RoomEvent,
  type: string,
  data: JsonRecord,
  text: string,
  streaming: boolean,
  replace = false,
) {
  const key = streamEventID(type, data);
  const index = streams.get(key);

  if (index === undefined) {
    if (text.length === 0) {
      return;
    }

    streams.set(key, result.length);

    if (mergedRows.has(event)) {
      result.push(event);

      return;
    }

    // A live fragment has an ID of its own, but the room stores the part under the shared key.
    const storedIDs = mergeStoredIDs(undefined, event, key);
    result.push(streamEvent({ ...event, storedIDs }, key, type, data, text, streaming));

    return;
  }

  const existing = result[index];
  const existingRaw = rawEvent(existing);

  if (!existingRaw) {
    return;
  }

  const existingData = asRecord(existingRaw.data);
  result[index] = streamEvent(
    {
      ...existing,
      through: laterMark(existing, event),
      storedIDs: mergeStoredIDs(existing, event, key),
    },
    key,
    type,
    data,
    replace && text.length > 0 ? text : textValue(existingData.delta ?? "") + (replace ? "" : text),
    streaming,
  );
}

function streamEvent(
  source: RoomEvent,
  key: string,
  type: string,
  data: JsonRecord,
  text: string,
  streaming: boolean,
): RoomEvent {
  const raw = rawEvent(source) ?? {};

  return mergedRow({
    ...source,
    id: key,
    payload: {
      type: "raw",
      event: {
        ...raw,
        type,
        data: { ...data, delta: text, streaming },
      },
    },
  });
}

function rawEvent(event: TimelineEvent): JsonRecord | undefined {
  if (event.kind !== "opencode" || event.payload.type !== "raw") {
    return undefined;
  }

  return asRecord(event.payload.event);
}

function asRecord(value: JsonValue | undefined): JsonRecord {
  return jsonRecord(value);
}
