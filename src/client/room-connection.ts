import { z } from "zod";
import { parseServerMessage, type ServerMessage } from "../shared/protocol";
import type { HandoffParticipant } from "../shared/handoff";

export type RoomRejection = "sign-in-required" | "forbidden" | "not-found";

interface RoomConnectionHandlers {
  onSocket: (socket: WebSocket | null) => void;
  onConnection: (connection: "connecting" | "connected" | "reconnecting") => void;
  onMessage: (message: ServerMessage) => void;
  onInvalidMessage: () => void;
  onRejected: (rejection: RoomRejection, reason: string) => void;
}

// The room closes refused connections with these codes; retrying cannot succeed.
const rejections = new Map<number, RoomRejection>([
  [4401, "sign-in-required"],
  [4403, "forbidden"],
  [4404, "not-found"],
]);

export function subscribeToRoom(
  roomID: string,
  controlOrigin: string,
  identity: Pick<HandoffParticipant, "id" | "name">,
  handlers: RoomConnectionHandlers,
) {
  const endpoint = new URL(`/api/rooms/${roomID}/ws`, controlOrigin);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  // The server assigns roles from the GitHub session; guests only suggest an ID and a name.
  endpoint.search = new URLSearchParams({
    participant: identity.id,
    name: identity.name,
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
      (event) => {
        listeners.abort();
        handlers.onSocket(null);
        const rejection = rejections.get(event.code);

        if (rejection) {
          handlers.onRejected(rejection, event.reason);

          return;
        }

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
