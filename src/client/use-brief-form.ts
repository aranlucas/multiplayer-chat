import { useState } from "react";
import type { ImplementationBrief } from "../shared/protocol";
import type { SaveOutcome } from "./pending-saves";

export type BriefUpdate = Pick<ImplementationBrief, "objective" | "constraints" | "validation">;

interface BriefText {
  objective: string;
  constraints: string;
  validation: string;
}

interface BriefFormState extends BriefText {
  open: boolean;
  saving: boolean;
  error?: string;
}

export interface BriefForm extends BriefFormState {
  start: () => void;
  cancel: () => void;
  write: (change: Partial<BriefText>) => void;
  save: () => void;
}

const empty: BriefFormState = {
  open: false,
  objective: "",
  constraints: "",
  validation: "",
  saving: false,
};

/** The brief being edited. Like a decision, it is kept until the room confirms it was saved. */
export function useBriefForm(
  brief: BriefUpdate,
  updateBrief: (brief: BriefUpdate, report: (outcome: SaveOutcome) => void) => void,
): BriefForm {
  const [form, setForm] = useState(empty);

  function save() {
    if (form.saving) {
      return;
    }

    const { objective, constraints, validation } = form;
    setForm({ ...form, saving: true, error: undefined });
    updateBrief(
      {
        objective: objective.trim(),
        constraints: lines(constraints),
        validation: lines(validation),
      },
      (outcome) =>
        setForm((current) => {
          const unchanged =
            current.open &&
            current.objective === objective &&
            current.constraints === constraints &&
            current.validation === validation;

          // Text written after a slow save stopped waiting is a different edit.
          if (!unchanged) {
            return outcome.saved && !current.saving ? { ...current, error: undefined } : current;
          }

          return outcome.saved ? empty : { ...current, saving: false, error: outcome.reason };
        }),
    );
  }

  return {
    ...form,
    start: () =>
      setForm({
        ...empty,
        open: true,
        objective: brief.objective,
        constraints: brief.constraints.join("\n"),
        validation: brief.validation.join("\n"),
      }),
    cancel: () => setForm(empty),
    write: (change) => setForm((current) => (current.saving ? current : { ...current, ...change })),
    save,
  };
}

function lines(value: string) {
  return value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}
