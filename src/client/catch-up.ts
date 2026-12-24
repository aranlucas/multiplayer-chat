import { z } from "zod";
import type { SeenMark } from "../shared/handoff";
import {
  SNAPSHOT_DECISION_LIMIT,
  type ImplementationBrief,
  type RoomDecision,
} from "../shared/protocol";
import { textValue } from "../shared/text-value";
import { WORKSPACE_DIRECTORY } from "../shared/workspace-change";
import { eventMark, type RoomEvent } from "./coalesce-events";
import { displayEvent } from "./event-display";
import type { RoomState } from "./use-room";

/**
 * Summarizes a room from its structured records only: no model call and no reading of intent from
 * messages. It uses what this connection already received, so it cannot show anything the viewer
 * could not open.
 */
export type CatchUpSource = Pick<
  RoomState,
  "room" | "viewer" | "events" | "olderEvents" | "brief" | "decisions" | "permissions" | "queue"
>;

export interface CatchUpLine {
  key: string;
  /** Names the person or the kind of request; the text follows it. */
  label?: string;
  text: string;
  detail?: string;
  /** The transcript row behind this line. Absent when that row is not in the loaded history. */
  eventID?: string;
  /** Changed since the reader last looked. Never set in a summary of the whole room. */
  isNew?: boolean;
}

export interface CatchUpSummary {
  /** Where the reader left off; absent when the summary covers the whole room. */
  since?: SeenMark;
  /** The last event this summary includes. */
  through: SeenMark;
  /** The oldest loaded event, when the room has older ones that were not sent. */
  historyStart?: SeenMark;
  decisionsTruncated: boolean;
  objective?: CatchUpLine;
  waiting: CatchUpLine[];
  decisions: CatchUpLine[];
  changes: CatchUpLine[];
  /** Commands can change files without recording which, so the file list may be incomplete. */
  commands: number;
  people: CatchUpLine[];
  /** Something happened that is worth interrupting the reader for. */
  noteworthy: boolean;
}

export interface AgentNow {
  text: string;
  detail?: string;
  eventID?: string;
}

/** Everything loaded so far: the newest event number and the newest time the room recorded. */
export function roomMark(source: Pick<CatchUpSource, "events" | "brief" | "decisions">): SeenMark {
  const mark = { seq: 0, at: source.brief.updatedAt ?? 0 };

  for (const event of source.events) {
    const { seq, at } = eventMark(event);
    mark.seq = Math.max(mark.seq, seq);
    mark.at = Math.max(mark.at, at);
  }

  for (const decision of source.decisions) {
    mark.at = Math.max(mark.at, decision.createdAt);
  }

  return mark;
}

/** Transcript rows added or updated after an event, however many stored events they merge. */
export function countAfter(events: RoomEvent[], seq: number): number {
  return events.filter((event) => eventMark(event).seq > seq).length;
}

export function summarizeRoom(source: CatchUpSource, since?: SeenMark): CatchUpSummary {
  const events = source.events.filter((event) => !since || eventMark(event).seq > since.seq);
  const first = source.events.at(0);
  const objective = summarizeObjective(source, since);
  const waiting = summarizeWaiting(source, since);
  const decisions = summarizeDecisions(source, since);
  const { changes, commands } = summarizeChanges(events);
  const { people, others, agentActed } = summarizePeople(source, events, decisions.records);

  const noteworthy = since
    ? objective?.isNew === true ||
      waiting.some((line) => line.isNew) ||
      decisions.lines.length > 0 ||
      changes.length > 0 ||
      others > 0 ||
      // While the agent is mid-turn the transcript already shows it working.
      (agentActed && source.room?.agentStatus !== "running")
    : objective !== undefined ||
      [waiting, decisions.lines, changes, people].some((lines) => lines.length > 0);

  return {
    since,
    through: roomMark(source),
    historyStart: first && source.olderEvents ? { seq: first.seq, at: first.createdAt } : undefined,
    decisionsTruncated:
      source.decisions.length >= SNAPSHOT_DECISION_LIMIT &&
      decisions.lines.length === source.decisions.length,
    objective,
    waiting,
    decisions: decisions.lines,
    changes,
    commands,
    people,
    noteworthy,
  };
}

const reviewLabels: Record<ImplementationBrief["review"]["status"], string> = {
  draft: "Draft plan, not reviewed yet",
  in_review: "Plan in review",
  approved: "Plan approved",
  changes_requested: "Plan changes requested",
};

function summarizeObjective(
  { brief, events }: CatchUpSource,
  since: SeenMark | undefined,
): CatchUpLine | undefined {
  if (!brief.objective) {
    return undefined;
  }

  const event = events.findLast(
    ({ payload }) => payload.type === "brief_review" && payload.action === "updated",
  );

  const { status, resolvedBy } = brief.review;

  return {
    key: "objective",
    text: brief.objective,
    detail: `${reviewLabels[status]}${resolvedBy ? ` by ${resolvedBy.name}` : ""}`,
    eventID: event?.id,
    isNew: brief.updatedAt !== undefined && isAfter(since, event, brief.updatedAt),
  };
}

interface WaitingLine extends CatchUpLine {
  at: number;
}

const permissionAskedSchema = z.object({
  event: z.object({ type: z.literal("permission.asked"), data: z.object({ id: z.string() }) }),
});

/** Requests that still need someone, whether or not the reader saw them before. */
export function summarizeWaiting(source: CatchUpSource, since?: SeenMark): CatchUpLine[] {
  const lines: WaitingLine[] = [];
  const asked = new Map<string, RoomEvent>();
  let reviewEvent: RoomEvent | undefined;

  for (const event of source.events) {
    if (event.payload.type === "brief_review" && event.payload.action === "started") {
      reviewEvent = event;
    }

    const permission = permissionAskedSchema.safeParse(event.payload);

    if (permission.success) {
      asked.set(permission.data.event.data.id, event);
    }

    const display = displayEvent(event);

    if (display.type === "question" && display.status === "pending") {
      lines.push({
        key: `question:${display.formID}`,
        label: "Question",
        text: display.detail || display.fields[0].title,
        detail:
          display.fields.length > 1 ? `${display.fields.length} questions to answer` : undefined,
        eventID: event.id,
        isNew: isAfter(since, event, event.createdAt),
        at: event.createdAt,
      });
    }
  }

  for (const permission of source.permissions) {
    if (permission.status !== "pending") {
      continue;
    }

    const event = asked.get(permission.id);
    lines.push({
      key: `permission:${permission.id}`,
      label: "Permission",
      text: permission.action,
      detail: [permission.resources.join(", "), permission.message].filter(Boolean).join(" · "),
      eventID: event?.id,
      isNew: isAfter(since, event, permission.createdAt),
      at: permission.createdAt,
    });
  }

  const { review } = source.brief;

  if (review.status === "in_review") {
    const at = review.startedAt ?? 0;
    lines.push({
      key: `review:${review.round}`,
      label: "Plan review",
      text: `Requested by ${review.startedBy?.name ?? "a participant"}`,
      eventID: reviewEvent?.id,
      isNew: isAfter(since, reviewEvent, at),
      at,
    });
  }

  return lines.toSorted((left, right) => left.at - right.at).map(({ at: _at, ...line }) => line);
}

function summarizeDecisions(source: CatchUpSource, since: SeenMark | undefined) {
  const loaded = new Set(source.events.map((event) => event.id));
  const recorded = new Map<string, RoomEvent>();

  for (const event of source.events) {
    if (event.payload.type === "decision") {
      recorded.set(textValue(event.payload.decisionID), event);
    }
  }

  const records = source.decisions
    .filter((decision) => !since || isAfter(since, recorded.get(decision.id), decision.createdAt))
    .toSorted((left, right) => left.createdAt - right.createdAt);

  const lines = records.map((decision): CatchUpLine => {
    // The event someone linked explains a decision better than the act of recording it.
    const eventID = [decision.sourceEventID, recorded.get(decision.id)?.id].find(
      (id) => id !== undefined && loaded.has(id),
    );

    return {
      key: `decision:${decision.id}`,
      text: decision.text,
      detail: [`Recorded by ${decision.actor.name}`, decision.rationale]
        .filter(Boolean)
        .join(" · "),
      eventID,
    };
  });

  return { records, lines };
}

const toolSuccessSchema = z.object({
  event: z.object({
    type: z.literal("session.tool.success"),
    data: z.object({
      tool: z.string(),
      input: z
        .object({
          path: z
            .string()
            .optional()
            .catch((): undefined => {}),
          filePath: z
            .string()
            .optional()
            .catch((): undefined => {}),
        })
        .catch({}),
    }),
  }),
});

const fileTools = new Set(["edit", "write"]);

const commandTools = new Set(["bash", "patch", "shell"]);

const publicationEvents = new Set(["deployment", "pull_request"]);

function changedFile(event: RoomEvent): string | undefined {
  const parsed = toolSuccessSchema.safeParse(event.payload);

  if (!parsed.success || !fileTools.has(parsed.data.event.data.tool)) {
    return undefined;
  }

  const { path, filePath } = parsed.data.event.data.input;

  return (path ?? filePath)?.replace(`${WORKSPACE_DIRECTORY}/`, "").replace(/^\.\//, "");
}

interface ChangedFile {
  edits: number;
  eventID: string;
}

function summarizeChanges(events: RoomEvent[]) {
  const files = new Map<string, ChangedFile>();
  const published: CatchUpLine[] = [];
  let commands = 0;

  for (const event of events) {
    const file = changedFile(event);
    const display = displayEvent(event);

    if (file) {
      files.set(file, { edits: (files.get(file)?.edits ?? 0) + 1, eventID: event.id });
    } else if (
      display.type === "tool" &&
      display.status === "completed" &&
      commandTools.has(display.title)
    ) {
      commands += 1;
    } else if (event.kind === "system" && publicationEvents.has(textValue(event.payload.type))) {
      published.push({
        key: `published:${event.id}`,
        text: textValue(event.payload.text),
        eventID: event.id,
      });
    }
  }

  const changes = [...files].map(([path, { edits, eventID }]): CatchUpLine => ({
    key: `file:${path}`,
    text: path,
    detail: edits > 1 ? `Changed ${edits} times` : undefined,
    eventID,
  }));

  return { changes: [...changes, ...published], commands };
}

type Phrase = (count: number) => string;

const times =
  (phrase: string): Phrase =>
  (count) =>
    count === 1 ? phrase : `${phrase} ${count} times`;

const counted =
  (verb: string, noun: string): Phrase =>
  (count) =>
    `${verb} ${count} ${noun}${count === 1 ? "" : "s"}`;

const phrases = {
  prompt: counted("sent", "prompt"),
  decision: counted("recorded", "decision"),
  updated: times("updated the brief"),
  started: times("requested a plan review"),
  commented: times("commented on the plan"),
  approved: times("approved the plan"),
  changes_requested: times("requested plan changes"),
  permissionApproved: counted("approved", "request"),
  permissionDenied: counted("denied", "request"),
  repository: times("changed the repository"),
  model: times("changed the model"),
} satisfies Record<string, Phrase>;

type Action = keyof typeof phrases;

const reviewActionSchema = z.enum([
  "updated",
  "started",
  "commented",
  "approved",
  "changes_requested",
]);

const settingSchema = z.enum(["repository", "model"]);

function actionOf(event: RoomEvent): Action | undefined {
  if (event.kind === "prompt") {
    return "prompt";
  }

  if (event.kind === "permission") {
    return event.payload.status === "approved" ? "permissionApproved" : "permissionDenied";
  }

  if (event.payload.type === "brief_review") {
    return reviewActionSchema.safeParse(event.payload.action).data;
  }

  return settingSchema.safeParse(event.payload.type).data;
}

interface Contribution {
  name: string;
  actions: Map<Action, number>;
  eventID?: string;
  prompt?: string;
}

function summarizePeople(source: CatchUpSource, events: RoomEvent[], decisions: RoomDecision[]) {
  const viewerID = source.viewer?.participant.id;
  const contributions = new Map<string, Contribution>();
  const agent = { replies: 0, completed: 0, failed: 0, eventID: "" };

  const contribution = (actor: Pick<RoomDecision["actor"], "id" | "name">) => {
    const entry: Contribution = contributions.get(actor.id) ?? {
      name: actor.name,
      actions: new Map(),
    };

    contributions.set(actor.id, entry);

    return entry;
  };

  const add = (entry: Contribution, action: Action) =>
    entry.actions.set(action, (entry.actions.get(action) ?? 0) + 1);

  for (const event of events) {
    const action = event.actor ? actionOf(event) : undefined;

    if (event.actor && (action || event.payload.type === "decision")) {
      const entry = contribution(event.actor);
      entry.eventID = event.id;

      if (action) {
        add(entry, action);
      }

      if (action === "prompt") {
        entry.prompt = clip(textValue(event.payload.text));
      }
    }

    const display = event.kind === "opencode" ? displayEvent(event) : undefined;

    if (display?.type === "text" && !display.streaming) {
      agent.replies += 1;
      agent.eventID = event.id;
    } else if (display?.type === "tool" && display.status !== "running") {
      agent[display.status] += 1;
      agent.eventID = event.id;
    }
  }

  // Counted from the records, which include decisions made before they had their own event.
  for (const decision of decisions) {
    add(contribution(decision.actor), "decision");
  }

  const people = [...contributions].map(([id, entry]): CatchUpLine => ({
    key: `person:${id}`,
    label: id === viewerID ? `${entry.name} (you)` : entry.name,
    text: [...entry.actions].map(([action, count]) => phrases[action](count)).join(", "),
    detail: entry.prompt ? `Latest prompt: “${entry.prompt}”` : undefined,
    eventID: entry.eventID,
  }));

  const agentActed = agent.eventID !== "";

  if (agentActed) {
    const tools = agent.completed + agent.failed;
    people.push({
      key: "agent",
      label: "OpenCode",
      text: [
        tools
          ? `${counted("ran", "tool")(tools)}${agent.failed ? ` (${agent.failed} failed)` : ""}`
          : "",
        agent.replies ? times("replied")(agent.replies) : "",
      ]
        .filter(Boolean)
        .join(", "),
      eventID: agent.eventID,
    });
  }

  return {
    people,
    others: [...contributions.keys()].filter((id) => id !== viewerID).length,
    agentActed,
  };
}

/** What the agent is doing at this moment. Shown live, unlike the rest of the summary. */
export function agentNow({ room, events, queue }: CatchUpSource): AgentNow {
  const queued = queue.length
    ? `${queue.length} follow-up${queue.length === 1 ? "" : "s"} queued`
    : undefined;

  const latest = events.findLast(
    (event) => event.kind === "opencode" || event.payload.type === "runner_error",
  );

  const eventID = latest?.id;

  if (!room) {
    return { text: "Loading" };
  }

  if (room.agentStatus !== "running") {
    const status = { idle: "Idle", paused: "Paused", error: "Stopped by an error" };

    return { text: status[room.agentStatus], detail: queued, eventID };
  }

  const display = latest ? displayEvent(latest) : undefined;

  if (display?.type === "tool" && display.status === "running") {
    return { text: `Running ${display.title}`, detail: queued, eventID };
  }

  if (display?.type === "question" && display.status === "pending") {
    return { text: "Waiting for an answer", detail: queued, eventID };
  }

  if (display?.type === "text" && display.streaming) {
    return { text: "Writing a reply", detail: queued, eventID };
  }

  return { text: "Working", detail: queued, eventID };
}

/** Event numbers decide order. Records without a loaded event fall back to the room's clock. */
function isAfter(since: SeenMark | undefined, event: RoomEvent | undefined, at: number): boolean {
  if (!since) {
    return false;
  }

  return event ? event.seq > since.seq : at > since.at;
}

function clip(text: string): string {
  const line = text.trim().split("\n", 1)[0];

  return line.length > 120 ? `${line.slice(0, 120).trimEnd()}…` : line;
}
