import type { DecisionForm } from "@/client/use-decision-form";

/** A closed, inert decision form. Component tests render it without recording a decision. */
export const decisionForm: DecisionForm = {
  open: false,
  text: "",
  rationale: "",
  saving: false,
  linked: false,
  start: () => {},
  cancel: () => {},
  write: () => {},
  save: () => {},
};
