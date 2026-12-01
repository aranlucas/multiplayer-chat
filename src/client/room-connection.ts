import { z } from "zod";
import { parseServerMessage, type ServerMessage } from "../shared/protocol";
import type { HandoffParticipant } from "../shared/handoff";

interface RoomConnectionHandlers {
  onSocket: (socket: WebSocket | null) => void;
  onConnection: (connection: "connecting" | "connected" | "reconnecting") => void;
  onMessage: (message: ServerMessage) => void;
  onInvalidMessage: () => void;
}

export function subscribeToRoom(
  roomID: string,
  controlOrigin: string,
  identity: HandoffParticipant,
  handlers: RoomConnectionHandlers,
) {
  const endpoint = new URL(`/api/rooms/${roomID}/ws`, controlOrigin);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  endpoint.search = new URLSearchParams({
    participant: identity.id,
    name: identity.name,
    role: identity.role,
  }).toString();
  let retryTimer: number | undefined;
  let retries = 0;

  function connect() {
    const socket = new WebSocket(endpoint);
    const listeners = new AbortController();
    const subscription = { signal: listeners.signal };
    handlers.onSocket(socket);
    handlers.onConnection(retries ? "reconnecting" : "connecting");
    socket.addEventListener(
      "open",
      () => {
        retries = 0;
        handlers.onConnection("connected");
      },
      subscription,
    );
    socket.addEventListener(
      "message",
      (event) => {
        try {
          handlers.onMessage(parseServerMessage(z.string().parse(event.data)));
        } catch {
          handlers.onInvalidMessage();
        }
      },
      subscription,
    );
    socket.addEventListener(
      "close",
      () => {
        listeners.abort();
        handlers.onSocket(null);
        handlers.onConnection("reconnecting");
        retries += 1;
        retryTimer = window.setTimeout(
          () => {
            disconnect = connect();
          },
          Math.min(1_000 * 2 ** retries, 10_000),
        );
      },
      subscription,
    );
    socket.addEventListener("error", () => socket.close(), subscription);

    return () => {
      listeners.abort();
      socket.close(1000, "component unmounted");
    };
  }

  let disconnect = connect();

  return () => {
    window.clearTimeout(retryTimer);
    disconnect();
    handlers.onSocket(null);
  };
}
