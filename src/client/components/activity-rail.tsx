import { memo, type ReactNode } from "react";
import { textOrFallback } from "../../shared/text-fallback";
import {
  Bot,
  Check,
  CircleEllipsis,
  CircleHelp,
  GitPullRequest,
  Terminal,
  UserRound,
} from "lucide-react";
import type { TimelineEvent } from "../../shared/protocol";
import { displayEvent, formatTime } from "../event-display";

interface ActivityRailProps {
  events: TimelineEvent[];
  selectedID?: string;
  onSelect: (id: string) => void;
  /** Sits beside the heading. */
  action?: ReactNode;
}

export function ActivityRail({ events, selectedID, onSelect, action }: ActivityRailProps) {
  return (
    <aside className="activity-rail">
      <div className="rail-heading">
        <span>OpenCode session</span>
        {action}
      </div>
      <div className="activity-list">
        {events.map((event) => (
          <ActivityRow
            event={event}
            key={event.id}
            selected={event.id === selectedID}
            onSelect={onSelect}
          />
        ))}
      </div>
    </aside>
  );
}

interface ActivityRowProps {
  event: TimelineEvent;
  selected: boolean;
  onSelect: (id: string) => void;
}

// A streamed token changes one row; the rest of the history must not render again.
const ActivityRow = memo(function ActivityRow({ event, selected, onSelect }: ActivityRowProps) {
  const display = displayEvent(event);

  return (
    <button
      className={`activity-row ${selected ? "is-selected" : ""}`}
      type="button"
      onClick={() => onSelect(event.id)}
    >
      <span className="activity-time">{formatTime(event.createdAt)}</span>
      <span className={`activity-icon activity-icon-${display.type}`}>
        {display.type === "prompt" ? (
          <UserRound size={15} />
        ) : display.type === "tool" ? (
          <Terminal size={15} />
        ) : display.type === "diff" ? (
          <GitPullRequest size={15} />
        ) : display.type === "question" ? (
          <CircleHelp size={15} />
        ) : display.type === "participant" ? (
          <UserRound size={15} />
        ) : display.type === "reasoning" || display.type === "text" ? (
          <Bot size={15} />
        ) : (
          <CircleEllipsis size={15} />
        )}
      </span>
      <span className="activity-content">
        <span className="activity-title">
          {display.title}
          {display.type === "prompt" && display.delivery === "queue" ? <em>Queued</em> : null}
        </span>
        <span className="activity-summary">
          {display.type === "tool"
            ? textOrFallback(display.detail, display.title)
            : display.type === "diff"
              ? `${display.title}  +${display.additions} −${display.deletions}`
              : "detail" in display
                ? display.detail
                : ""}
        </span>
      </span>
      {(display.type === "tool" && display.status === "completed") ||
      (display.type === "question" && display.status === "answered") ? (
        <Check className="activity-check" size={14} />
      ) : null}
    </button>
  );
});
