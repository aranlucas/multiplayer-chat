import {
  handoffParticipantSchema as roomIdentitySchema,
  type HandoffParticipant as RoomIdentity,
} from "../shared/handoff";

import { textOrFallback } from "../shared/text-fallback";
import { subscribeToRoom, type RoomRejection } from "./room-connection";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { queuedPrompts, SNAPSHOT_EVENT_LIMIT } from "../shared/protocol";
import type {
  ClientMessage,
  DeliveryMode,
  Participant,
  ImplementationBrief,
  OpenCodeModelOption,
  PermissionRequest,
  QueuedPrompt,
  RoomInfo,
  RoomDecision,
  RoomViewer,
  ServerMessage,
  TimelineEvent,
} from "../shared/protocol";
import { coalesceTimelineEvents, snapshotRows, type RoomEvent } from "./coalesce-events";
import { createPendingSaves, type SaveOutcome } from "./pending-saves";
import type { BriefUpdate } from "./use-brief-form";

export type NewDecision = Pick<RoomDecision, "text" | "rationale" | "sourceEventID">;

/** Sent from a form that stays open until the room answers. */
type FormMessage = Extract<ClientMessage, FormMessageType>;

interface FormMessageType {
  type: "brief.update" | "decision.create";
}

export interface RoomState {
  room?: RoomInfo;
  /** Who the server admitted this connection as, and what it may do. */
  viewer?: RoomViewer;
  /** Set when the room refused the connection; the client stops reconnecting. */
  rejection?: { reason: RoomRejection; message: string };
  models: OpenCodeModelOption[];
  participants: Participant[];
  events: RoomEvent[];
  /** The room has history from before the first event the snapshot carried. */
  olderEvents: boolean;
  permissions: PermissionRequest[];
  queue: QueuedPrompt[];
  brief: ImplementationBrief;
  decisions: RoomDecision[];
  connection: "connecting" | "connected" | "reconnecting" | "offline";
  /** This connection's snapshot arrived. An open socket alone still shows the previous state. */
  synced: boolean;
  error?: string;
  questionReset?: number;
}

const initialState: RoomState = {
  models: [],
  participants: [],
  events: [],
  olderEvents: false,
  permissions: [],
  queue: [],
  brief: {
    objective: "",
    constraints: [],
    validation: [],
    revision: 0,
    review: { status: "draft", round: 0 },
    reviewComments: [],
  },
  decisions: [],
  connection: "connecting",
  synced: false,
};

function appendEvent(current: RoomState, incoming: TimelineEvent): RoomState {
  const { events } = current;
  const existing = events.findIndex((event) => event.id === incoming.id);

  // The snapshot queue can include prompts older than the loaded transcript.
  let queue = current.queue;

  if (incoming.kind === "prompt" && incoming.payload.delivery === "queue") {
    if (incoming.payload.queueStatus === "consumed") {
      queue = queue.filter((prompt) => prompt.eventID !== incoming.id);
    } else if (incoming.payload.queueStatus === "pending") {
      // Consumption is final, even if a pending event is replayed.
      if (events[existing]?.payload.queueStatus === "consumed") {
        return current;
      }

      if (!queue.some((prompt) => prompt.eventID === incoming.id)) {
        queue = [...queue, ...queuedPrompts([incoming])];
      }
    }
  }

  const next =
    existing < 0
      ? [...events, incoming]
      : events.map((event, index) => (index === existing ? incoming : event));

  return { ...current, events: coalesceTimelineEvents(next), queue };
}

export function getIdentity(roomID: string): RoomIdentity {
  const params = new URLSearchParams(window.location.search);
  const remembered = rememberedIdentity(roomID);

  const requestedName = textOrFallback(
    params.get("name")?.trim(),
    textOrFallback(remembered?.name, "You"),
  );

  // Only a display hint: the server assigns the role from the Relay session.
  const requestedRole = remembered?.role ?? "contributor";

  const storageKey = `relay:${roomID}:${requestedName}:participant`;

  // A same-name handoff in another tab can overwrite the shared name lookup.
  let id =
    remembered?.name === requestedName ? remembered.id : window.localStorage.getItem(storageKey);

  if (id === null || id.length === 0) {
    id = crypto.randomUUID();
  }

  const identity = { id, name: requestedName, role: requestedRole };
  rememberIdentity(roomID, identity);

  return identity;
}

export function rememberIdentity(roomID: string, identity: RoomIdentity) {
  window.localStorage.setItem(`relay:${roomID}:${identity.name}:participant`, identity.id);
  const key = `relay:${roomID}:identity`;
  const value = JSON.stringify(identity);
  window.sessionStorage.setItem(key, value);
  window.localStorage.setItem(key, value);
}

function rememberedIdentity(roomID: string): RoomIdentity | undefined {
  const key = `relay:${roomID}:identity`;

  for (const storage of [window.sessionStorage, window.localStorage]) {
    try {
      const value = storage.getItem(key);

      if (!value) {
        continue;
      }

      const identity = roomIdentitySchema.safeParse(JSON.parse(value));

      if (identity.success) {
        return identity.data;
      }
    } catch {
      // Try the persistent fallback when tab identity state is malformed.
    }
  }

  return undefined;
}

export function useRoom(
  roomID: string,
  identity: RoomIdentity,
  controlOrigin = window.location.origin,
) {
  const [state, setState] = useState<RoomState>(initialState);
  const socketRef = useRef<WebSocket | null>(null);
  const [saves] = useState(createPendingSaves);

  const handleMessage = useCallback((message: ServerMessage) => {
    setState((current) => {
      if (message.type === "snapshot") {
        return {
          ...current,
          room: message.room,
          viewer: message.viewer,
          models: message.models,
          participants: message.participants,
          events: snapshotRows(message.events),
          // Numbering can start after 1 in an old room, so a full snapshot is needed as well.
          olderEvents: message.events.length >= SNAPSHOT_EVENT_LIMIT && message.events[0].seq > 1,
          permissions: message.permissions,
          queue: message.queue,
          brief: message.brief,
          decisions: message.decisions,
          connection: "connected",
          synced: true,
          error: undefined,
        };
      }

      if (message.type === "event") {
        return appendEvent(current, message.event);
      }

      if (message.type === "presence") {
        return { ...current, participants: message.participants };
      }

      if (message.type === "room") {
        return { ...current, room: message.room };
      }

      if (message.type === "permissions") {
        return { ...current, permissions: message.permissions };
      }

      if (message.type === "planning") {
        return {
          ...current,
          brief: message.brief,
          decisions: message.decisions,
        };
      }

      if (message.type === "ack") {
        // The room confirmed a later action, so an earlier error is stale.
        return current.error === undefined ? current : { ...current, error: undefined };
      }

      if (message.type === "error") {
        return {
          ...current,
          error: message.message,
          questionReset: (current.questionReset ?? 0) + 1,
        };
      }

      return current;
    });
  }, []);

  const { id, name } = identity;
  useEffect(() => {
    const subscription = subscribeToRoom(
      roomID,
      controlOrigin,
      { id, name },
      {
        onSocket: (socket) => {
          socketRef.current = socket;

          if (!socket) {
            saves.disconnected();
          }
        },
        onConnection: (connection) =>
          setState((current) =>
            connection === "connected"
              ? { ...current, connection, synced: false, error: undefined }
              : {
                  ...current,
                  connection,
                  synced: false,
                  questionReset: (current.questionReset ?? 0) + 1,
                },
          ),
        onMessage: (message) => {
          if (!saves.answered(message)) {
            handleMessage(message);
          }
        },
        onInvalidMessage: () =>
          setState((current) => ({
            ...current,
            error: "Received an unreadable room event",
            questionReset: (current.questionReset ?? 0) + 1,
          })),
        onRejected: (reason, message) =>
          setState((current) => ({
            ...current,
            connection: "offline",
            synced: false,
            rejection: { reason, message },
          })),
      },
    );

    return subscription;
  }, [controlOrigin, handleMessage, id, name, roomID, saves]);

  const transmit = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;

    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return false;
    }

    socket.send(JSON.stringify(message));

    return true;
  }, []);

  const send = useCallback(
    (message: ClientMessage) => {
      const sent = transmit(message);

      if (!sent) {
        setState((current) => ({
          ...current,
          error: "The room is reconnecting. Your message was not sent.",
        }));
      }

      return sent;
    },
    [transmit],
  );

  const save = useCallback(
    (message: FormMessage, report: (outcome: SaveOutcome) => void) => {
      const requestID = crypto.randomUUID();

      // Waiting starts first: sending can already reveal that the connection is gone.
      saves.expect(requestID, report);

      if (!transmit({ ...message, requestID })) {
        saves.settle(requestID, {
          saved: false,
          reason: "The room is reconnecting. This was not sent; save it again in a moment.",
        });
      }
    },
    [saves, transmit],
  );

  const actions = useMemo(
    () => ({
      prompt(this: void, text: string, delivery: DeliveryMode) {
        return send({
          type: "prompt",
          text,
          delivery,
          requestID: crypto.randomUUID(),
        });
      },
      reply(this: void, requestID: string, reply: "once" | "reject") {
        return send({ type: "permission.reply", requestID, reply });
      },
      answerQuestion(
        this: void,
        sessionID: string,
        formID: string,
        answer: Record<string, string | string[]>,
      ) {
        return send({
          type: "question.reply",
          sessionID,
          formID,
          answer,
          requestID: crypto.randomUUID(),
        });
      },
      dismissQuestion(this: void, sessionID: string, formID: string) {
        return send({
          type: "question.cancel",
          sessionID,
          formID,
          requestID: crypto.randomUUID(),
        });
      },
      pause(this: void) {
        return send({ type: "agent.pause" });
      },
      renameRoom(this: void, title: string) {
        return send({
          type: "room.rename",
          title,
          requestID: crypto.randomUUID(),
        });
      },
      configureRepository(this: void, repository: string, branch: string) {
        return send({
          type: "room.configure",
          repository,
          branch,
          requestID: crypto.randomUUID(),
        });
      },
      configureModel(this: void, model: string) {
        return send({
          type: "room.model.configure",
          model,
          requestID: crypto.randomUUID(),
        });
      },
      updateBrief(this: void, brief: BriefUpdate, report: (outcome: SaveOutcome) => void) {
        save({ type: "brief.update", ...brief }, report);
      },
      createDecision(this: void, decision: NewDecision, report: (outcome: SaveOutcome) => void) {
        save({ type: "decision.create", ...decision }, report);
      },
      startBriefReview(this: void) {
        return send({
          type: "brief.review.start",
          requestID: crypto.randomUUID(),
        });
      },
      commentOnBrief(this: void, text: string) {
        return send({
          type: "brief.review.comment",
          text,
          requestID: crypto.randomUUID(),
        });
      },
      resolveBriefReview(this: void, outcome: "approved" | "changes_requested", comment?: string) {
        return send({
          type: "brief.review.resolve",
          outcome,
          comment,
          requestID: crypto.randomUUID(),
        });
      },
    }),
    [save, send],
  );

  return { state, actions };
}
