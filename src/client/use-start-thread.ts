import { useCallback, useState } from "react";
import { createThread } from "./room-bootstrap";

interface StartThreadState {
  starting: boolean;
  error?: string;
}

/** Starts a room and keeps the failure visible; success navigates away. */
export function useStartThread(controlOrigin?: string) {
  const [state, setState] = useState<StartThreadState>({ starting: false });

  const start = useCallback(() => {
    setState({ starting: true });
    createThread(controlOrigin).catch((cause: unknown) => {
      setState({
        starting: false,
        error: cause instanceof Error ? cause.message : "Unable to start a thread",
      });
    });
  }, [controlOrigin]);

  return { ...state, start };
}
