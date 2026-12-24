import { useState } from "react";
import type { SaveOutcome } from "./pending-saves";
import type { NewDecision } from "./use-room";

interface DecisionFormState {
  open: boolean;
  text: string;
  rationale: string;
  saving: boolean;
  error?: string;
}

export interface DecisionForm extends DecisionFormState {
  /** The decision will point at the selected transcript row. */
  linked: boolean;
  start: () => void;
  cancel: () => void;
  write: (change: Partial<Pick<DecisionFormState, "text" | "rationale">>) => void;
  save: () => void;
}

const empty: DecisionFormState = { open: false, text: "", rationale: "", saving: false };

/**
 * A decision being written. It belongs to the room session, not to the panel that shows it, so the
 * text outlives a phone tab switch; it is cleared only once the room confirms it was recorded.
 */
export function useDecisionForm(
  createDecision: (decision: NewDecision, report: (outcome: SaveOutcome) => void) => void,
  sourceEventID: string | undefined,
): DecisionForm {
  const [form, setForm] = useState(empty);

  function save() {
    const { text, rationale, saving } = form;

    if (saving) {
      return;
    }

    if (text.trim() === "") {
      setForm({ ...form, error: "Write the decision before recording it." });

      return;
    }

    setForm({ ...form, saving: true, error: undefined });
    createDecision(
      { text: text.trim(), rationale: rationale.trim() || undefined, sourceEventID },
      (outcome) =>
        setForm((current) => {
          // Text written after a slow save stopped waiting is a different decision.
          if (current.text !== text || current.rationale !== rationale) {
            return outcome.saved && !current.saving ? { ...current, error: undefined } : current;
          }

          return outcome.saved
            ? empty
            : { ...current, open: true, saving: false, error: outcome.reason };
        }),
    );
  }

  return {
    ...form,
    linked: sourceEventID !== undefined,
    start: () => setForm((current) => ({ ...current, open: true })),
    cancel: () => setForm((current) => ({ ...current, open: false })),
    write: (change) => setForm((current) => (current.saving ? current : { ...current, ...change })),
    save,
  };
}
