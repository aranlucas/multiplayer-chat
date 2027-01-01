import type { BriefForm } from "@/client/use-brief-form";

/** A closed, inert brief form. Component tests render it without editing the brief. */
export const briefForm: BriefForm = {
  open: false,
  objective: "",
  constraints: "",
  validation: "",
  saving: false,
  start: () => {},
  cancel: () => {},
  write: () => {},
  save: () => {},
};
