import type { ServerMessage } from "../shared/protocol";

export type SaveOutcome = { saved: true } | { saved: false; reason: string };

type Report = (outcome: SaveOutcome) => void;

interface PendingSave {
  report: Report;
  timer: number;
}

const ANSWER_TIMEOUT_MS = 10_000;

const DROPPED =
  "The connection dropped before this was confirmed. Check the list below before recording it again.";

const UNANSWERED =
  "The room has not confirmed this yet. Check the list below before recording it again.";

/** Requests whose sender waits for the room's own answer: being sent is not being saved. */
export function createPendingSaves() {
  const pending = new Map<string, PendingSave>();

  /** Reports the outcome to its sender. False when nobody here is waiting for that request. */
  function settle(requestID: string, outcome: SaveOutcome): boolean {
    const save = pending.get(requestID);

    if (!save) {
      return false;
    }

    window.clearTimeout(save.timer);
    pending.delete(requestID);
    save.report(outcome);

    return true;
  }

  return {
    settle,
    /** True when the message was an answer to one of these, whose sender then shows it. */
    answered(message: ServerMessage): boolean {
      if ((message.type !== "ack" && message.type !== "error") || !message.requestID) {
        return false;
      }

      return settle(
        message.requestID,
        message.type === "ack" ? { saved: true } : { saved: false, reason: message.message },
      );
    },
    /** Reports a silent room after a while, but keeps listening: a late answer is the true one. */
    expect(requestID: string, report: Report) {
      const timer = window.setTimeout(
        () => report({ saved: false, reason: UNANSWERED }),
        ANSWER_TIMEOUT_MS,
      );

      pending.set(requestID, { report, timer });
    },
    /** Answers arrive only on the connection that asked. */
    disconnected() {
      for (const requestID of pending.keys()) {
        settle(requestID, { saved: false, reason: DROPPED });
      }
    },
  };
}
