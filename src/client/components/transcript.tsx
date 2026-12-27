import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDotDashed,
  CircleHelp,
  Copy,
  LoaderCircle,
  Terminal,
  UserRound,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type { PermissionRequest, TimelineEvent } from "../../shared/protocol";
import { displayEvent, formatTime, type DisplayEvent } from "../event-display";
import { PermissionCard } from "./permission-card";
import { QuestionCard } from "./question-card";

interface TranscriptProps {
  events: TimelineEvent[];
  selectedID?: string;
  /** Changes when someone asks to see the selected event again. */
  revealRequest?: number;
  pendingPermission?: PermissionRequest;
  canApprove: boolean;
  onReply: (id: string, reply: "once" | "reject") => void;
  onQuestionReply: (
    sessionID: string,
    formID: string,
    answer: Record<string, string | string[]>,
  ) => boolean;
  onQuestionCancel: (sessionID: string, formID: string) => boolean;
  /** Forwarded to question cards so a lost reply re-enables them. */
  questionResetSignal?: number;
}

interface TranscriptRowProps {
  event: TimelineEvent;
  selected: boolean;
  elementRef?: React.RefObject<HTMLDivElement | null>;
}

interface TranscriptEventProps extends TranscriptRowProps {
  onQuestionReply: TranscriptProps["onQuestionReply"];
  onQuestionCancel: TranscriptProps["onQuestionCancel"];
  questionResetSignal?: number;
}

export function Transcript({
  events,
  selectedID,
  revealRequest,
  pendingPermission,
  canApprove,
  onReply,
  onQuestionReply,
  onQuestionCancel,
  questionResetSignal,
}: TranscriptProps) {
  const selectedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selectedID) {
      selectedRef.current?.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
        block: "center",
      });
    }
  }, [selectedID, revealRequest]);

  return (
    <section className="transcript" aria-label="Agent session transcript">
      <div className="transcript-scroll">
        <div className="transcript-inner">
          {events.length === 0 ? (
            <div className="transcript-empty">
              <h2>Start a shared conversation</h2>
              <p>Send a prompt below. Agent updates and teammates’ messages will appear here.</p>
            </div>
          ) : null}
          {events.map((event) => (
            <TranscriptEvent
              event={event}
              key={event.id}
              selected={event.id === selectedID}
              elementRef={event.id === selectedID ? selectedRef : undefined}
              onQuestionReply={onQuestionReply}
              onQuestionCancel={onQuestionCancel}
              questionResetSignal={questionResetSignal}
            />
          ))}
          {pendingPermission ? (
            <div className="mobile-inline-permission">
              <PermissionCard
                permission={pendingPermission}
                canApprove={canApprove}
                onReply={onReply}
                compact
              />
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

// A streamed token changes one row; the rest of the history must not render again.
const TranscriptEvent = memo(function TranscriptEvent({
  event,
  selected,
  elementRef,
  onQuestionReply,
  onQuestionCancel,
  questionResetSignal,
}: TranscriptEventProps) {
  const display = displayEvent(event);

  const Icon = eventIcons[display.type];

  return (
    <div
      className={`transcript-event event-${display.type} ${selected ? "is-selected" : ""}`}
      ref={elementRef}
    >
      <div className="event-gutter">
        <span className="event-time">{formatTime(event.createdAt)}</span>
        <span className="event-marker">
          <Icon size={17} />
        </span>
      </div>
      {display.type === "tool" ? (
        <ToolEvent display={display} />
      ) : display.type === "question" ? (
        <div className="event-body question-event-body">
          <QuestionCard
            question={display}
            resetSignal={questionResetSignal}
            onReply={onQuestionReply}
            onCancel={onQuestionCancel}
          />
        </div>
      ) : (
        <EventBody display={display} />
      )}
    </div>
  );
});

const eventIcons = {
  tool: Terminal,
  question: CircleHelp,
  prompt: UserRound,
  reasoning: Bot,
  text: Bot,
  permission: CircleDotDashed,
  participant: CircleDotDashed,
  system: CircleDotDashed,
};

type ToolDisplay = Extract<DisplayEvent, { type: "tool" }>;

interface EventBodyProps {
  display: Exclude<DisplayEvent, ToolDisplay | Extract<DisplayEvent, { type: "question" }>>;
}

function EventBody({ display }: EventBodyProps) {
  return (
    <div className="event-body">
      <div className="event-heading">
        <strong>{display.title}</strong>
        {display.type === "prompt" && display.delivery === "queue" ? (
          <span className="queue-label">Queued</span>
        ) : null}
        {display.type === "reasoning" && display.streaming ? (
          <LoaderCircle className="spin" size={14} />
        ) : null}
      </div>
      <p>{display.detail}</p>
    </div>
  );
}

interface ToolEventProps {
  display: ToolDisplay;
}

function ToolEvent({ display }: ToolEventProps) {
  const [expanded, setExpanded] = useState(() => Boolean(display.output));
  const successful = display.status === "completed";

  return (
    <div className="event-body tool-event-body">
      <div className="tool-header-wrap">
        <button
          className="tool-header"
          type="button"
          onClick={() => setExpanded((value) => !value)}
        >
          <Terminal size={15} />
          <code>{display.title}</code>
          <span className="tool-spacer" />
          {display.status === "running" ? <LoaderCircle className="spin" size={15} /> : null}
          {successful ? <Check className="tool-success" size={16} /> : null}
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
        {successful && display.command ? <CopyCommand command={display.command} /> : null}
      </div>
      {display.detail ? <div className="tool-summary">{display.detail}</div> : null}
      {expanded && display.output ? <pre className="tool-output">{display.output}</pre> : null}
    </div>
  );
}

interface CopyCommandProps {
  command: string;
}

function CopyCommand({ command }: CopyCommandProps) {
  const [copied, setCopied] = useState(false);

  async function copyCommand() {
    try {
      await copyText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button
      className="tool-copy"
      type="button"
      onClick={() => {
        void copyCommand();
      }}
      aria-label={copied ? "Copied command" : "Copy command"}
      title={copied ? "Copied" : "Copy command"}
    >
      {copied ? <Check size={15} /> : <Copy size={15} />}
    </button>
  );
}

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();

    if (!copied) {
      throw new Error("Clipboard copy was rejected");
    }
  }
}
