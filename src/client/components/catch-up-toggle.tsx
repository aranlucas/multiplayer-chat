import { History } from "lucide-react";
import type { Ref } from "react";

export interface CatchUpToggleProps {
  panelID: string;
  expanded: boolean;
  disabled: boolean;
  onToggle: () => void;
  ref?: Ref<HTMLButtonElement>;
}

export function CatchUpToggle({ panelID, expanded, disabled, onToggle, ref }: CatchUpToggleProps) {
  return (
    <button
      className={`catch-up-toggle ${expanded ? "is-active" : ""}`}
      type="button"
      aria-expanded={expanded}
      aria-controls={expanded ? panelID : undefined}
      disabled={disabled}
      onClick={onToggle}
      ref={ref}
    >
      <History size={14} aria-hidden="true" /> Catch up
    </button>
  );
}
