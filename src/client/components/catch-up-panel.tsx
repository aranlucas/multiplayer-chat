import { X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { SeenMark } from "../../shared/handoff";
import type { AgentNow, CatchUpLine } from "../catch-up";
import type { CatchUpView } from "../catch-up-session";
import { formatMoment } from "../event-display";
import { keepReadingPlace } from "../reading-place";

const RECENT_LINES = 5;

interface CatchUpPanelProps {
  id: string;
  view: CatchUpView;
  agent: AgentNow;
  /** Transcript rows added or updated after the summary's boundary. */
  newer: number;
  /** Requests that are still open now, by line key. */
  open: ReadonlySet<string>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSelect: (eventID: string) => void;
  onScope: (scope: "since" | "room") => void;
  onAddNew: () => void;
  onDismiss: () => void;
}

export function CatchUpPanel({
  id,
  view: { summary, baseline, aside },
  agent,
  newer,
  open,
  headingRef,
  onSelect,
  onScope,
  onAddNew,
  onDismiss,
}: CatchUpPanelProps) {
  const titleID = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const restorePlace = useRef<(() => void) | undefined>(undefined);
  const { since, through, historyStart, objective, waiting, decisions, changes, people } = summary;
  const scope = since ? "since" : "room";

  useLayoutEffect(() => {
    restorePlace.current?.();
    restorePlace.current = undefined;
  }, [summary]);

  function addNew() {
    restorePlace.current = scrollRef.current ? keepReadingPlace(scrollRef.current) : undefined;
    onAddNew();
    headingRef.current?.focus({ preventScroll: true });
  }

  const resolved = new Set(waiting.map((line) => line.key).filter((key) => !open.has(key)));

  const nothing =
    !objective && [waiting, decisions, changes, people].every((lines) => lines.length === 0);

  return (
    <section id={id} className={`catch-up ${aside ? "is-aside" : ""}`} aria-labelledby={titleID}>
      <header className="catch-up-heading">
        <h2 id={titleID} ref={headingRef} tabIndex={-1}>
          What you missed
        </h2>
        <button
          className="catch-up-dismiss"
          type="button"
          aria-label="Dismiss catch-up"
          onClick={onDismiss}
        >
          <X size={18} />
        </button>
        <p className="catch-up-boundary">
          {since
            ? since.seq > 0
              ? `Since ${describeMark(since)} · up to ${describeMark(through)}`
              : `Since you joined · up to ${describeMark(through)}`
            : `The room so far · up to ${describeMark(through)}`}
        </p>
        {baseline ? (
          <div className="catch-up-scope" role="group" aria-label="Summary range">
            <button type="button" aria-pressed={scope === "since"} onClick={() => onScope("since")}>
              Since you left
            </button>
            <button type="button" aria-pressed={scope === "room"} onClick={() => onScope("room")}>
              Whole room
            </button>
          </div>
        ) : null}
      </header>
      <div className="catch-up-scroll" ref={scrollRef}>
        <div className="catch-up-section">
          <h3>Agent now</h3>
          <ul>
            <Line line={{ key: "agent-now", ...agent }} onSelect={onSelect} />
          </ul>
        </div>
        {objective ? (
          <div className="catch-up-section">
            <h3>Objective</h3>
            <ul>
              <Line line={objective} onSelect={onSelect} />
            </ul>
          </div>
        ) : null}
        <Section
          key={`waiting:${scope}`}
          title="Still waiting"
          lines={waiting}
          resolved={resolved}
          showAll
          onSelect={onSelect}
        />
        <Section
          key={`decisions:${scope}`}
          title="Decisions"
          lines={decisions}
          note={
            summary.decisionsTruncated
              ? "Only the most recent decisions are loaded; older ones are not listed."
              : undefined
          }
          onSelect={onSelect}
        />
        <Section
          key={`changes:${scope}`}
          title="Files and previews"
          lines={changes}
          note={
            summary.commands > 0
              ? `${summary.commands} command${summary.commands === 1 ? "" : "s"} also ran. Commands can change files that are not listed here.`
              : undefined
          }
          onSelect={onSelect}
        />
        <Section
          key={`people:${scope}`}
          title="Who did what"
          lines={people}
          showAll
          onSelect={onSelect}
        />
        {nothing ? <p className="catch-up-note">Nothing to summarize here yet.</p> : null}
        {historyStart ? (
          <p className="catch-up-note" role="note">
            {since && since.seq >= historyStart.seq - 1
              ? `This room has history from before ${describeMark(historyStart)} that is not loaded. An older question that is still open would not be listed.`
              : `Incomplete: only history from ${describeMark(historyStart)} is loaded. Earlier changes, people and unanswered questions are missing.`}
          </p>
        ) : null}
      </div>
      {/* Below the lines, so its arrival never moves the one being read. */}
      {newer > 0 ? (
        <div className="catch-up-newer">
          <span>{newer} new since this summary</span>
          <button type="button" onClick={addNew}>
            Add to summary
          </button>
        </div>
      ) : null}
    </section>
  );
}

function describeMark({ seq, at }: SeenMark) {
  return at > 0 ? `event ${seq}, ${formatMoment(at)}` : `event ${seq}`;
}

interface SectionProps {
  title: string;
  lines: CatchUpLine[];
  resolved?: ReadonlySet<string>;
  note?: string;
  showAll?: boolean;
  onSelect: (eventID: string) => void;
}

function Section({ title, lines, resolved, note, showAll = false, onSelect }: SectionProps) {
  // Fixed when the section first appears: adding newer lines must not hide ones on screen.
  const [hidden, setHidden] = useState(() =>
    showAll ? 0 : Math.max(0, lines.length - RECENT_LINES),
  );

  if (lines.length === 0 && !note) {
    return null;
  }

  return (
    <div className="catch-up-section">
      <h3>
        {title} {lines.length > 0 ? <span>{lines.length}</span> : null}
      </h3>
      {hidden > 0 ? (
        <button className="catch-up-earlier" type="button" onClick={() => setHidden(0)}>
          Show {hidden} earlier
        </button>
      ) : null}
      {lines.length > 0 ? (
        <ul>
          {lines.slice(hidden).map((line) => (
            <Line
              key={line.key}
              line={line}
              resolved={resolved?.has(line.key)}
              onSelect={onSelect}
            />
          ))}
        </ul>
      ) : null}
      {note ? <p className="catch-up-note">{note}</p> : null}
    </div>
  );
}

interface LineProps {
  line: CatchUpLine;
  resolved?: boolean;
  onSelect: (eventID: string) => void;
}

function Line({ line, resolved = false, onSelect }: LineProps) {
  const { eventID } = line;

  const content = (
    <>
      <span className="catch-up-text">
        {line.label ? <strong>{line.label}</strong> : null} {line.text}
        {resolved ? <em className="catch-up-resolved">Resolved</em> : null}
        {line.isNew && !resolved ? <em>New</em> : null}
      </span>
      {line.detail ? <span className="catch-up-detail">{line.detail}</span> : null}
    </>
  );

  return (
    <li data-reading-key={line.key}>
      {eventID ? (
        <button className="catch-up-line" type="button" onClick={() => onSelect(eventID)}>
          {content}
        </button>
      ) : (
        <div className="catch-up-line">
          {content}
          {line.key === "agent-now" ? null : (
            <span className="catch-up-detail">Its event is not in the loaded history</span>
          )}
        </div>
      )}
    </li>
  );
}
