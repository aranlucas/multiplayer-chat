import { describe, expect, it } from "vitest";
import {
  agentNow,
  countAfter,
  roomMark,
  summarizeRoom,
  summarizeWaiting,
  type CatchUpLine,
  type CatchUpSource,
} from "@/client/catch-up";
import { coalesceTimelineEvents } from "@/client/coalesce-events";
import type { JsonRecord } from "@/shared/json-value";
import { SNAPSHOT_DECISION_LIMIT, type RoomDecision, type TimelineEvent } from "@/shared/protocol";

const maya: RoomDecision["actor"] = { id: "maya", name: "Maya", role: "maintainer", color: "blue" };

const sam: RoomDecision["actor"] = { id: "sam", name: "Sam", role: "contributor", color: "green" };

const at = (seq: number) => seq * 1_000;

function stored(seq: number, event: Partial<TimelineEvent>): TimelineEvent {
  return { seq, id: `event-${seq}`, kind: "system", createdAt: at(seq), payload: {}, ...event };
}

const prompt = (seq: number, actor: RoomDecision["actor"], text: string) =>
  stored(seq, { kind: "prompt", actor, payload: { text, delivery: "steer" } });

const raw = (seq: number, type: string, data: JsonRecord) =>
  stored(seq, {
    kind: "opencode",
    payload: { type: "raw", event: { type, data: { sessionID: "ses", ...data } } },
  });

const tool = (seq: number, callID: string, name: string, input: JsonRecord, end = "success") => [
  raw(seq, "session.tool.called", { callID, tool: name, input }),
  raw(seq + 1, `session.tool.${end}`, { callID, tool: name, input }),
];

const question = (seq: number, id: string, text: string) =>
  raw(seq, "form.created", {
    form: {
      id,
      sessionID: "ses",
      metadata: { kind: "question" },
      fields: [{ key: "a", type: "string", title: "Title", description: text, options: [] }],
    },
  });

function decision(id: string, seq: number, extra: Partial<RoomDecision> = {}): RoomDecision {
  return { id, text: `Decision ${id}`, actor: maya, createdAt: at(seq), ...extra };
}

function room(events: TimelineEvent[], extra: Partial<CatchUpSource> = {}): CatchUpSource {
  return {
    room: undefined,
    viewer: { participant: sam, canManage: false, canPrompt: true },
    events: coalesceTimelineEvents(events),
    olderEvents: false,
    brief: {
      objective: "",
      constraints: [],
      validation: [],
      revision: 0,
      review: { status: "draft", round: 0 },
      reviewComments: [],
    },
    decisions: [],
    permissions: [],
    queue: [],
    ...extra,
  };
}

const texts = (lines: CatchUpLine[]) => lines.map((line) => line.text);

describe("event boundary", () => {
  it("includes the last stored event merged into a row, not the row's first one", () => {
    const events = [prompt(1, maya, "Go"), ...tool(2, "a", "edit", { path: "a.ts" })];

    expect(summarizeRoom(room(events)).through).toEqual({ seq: 3, at: at(3) });
  });

  it("shows a returning reader only what happened after their mark", () => {
    const before = [prompt(1, maya, "Start"), ...tool(2, "a", "edit", { path: "old.ts" })];
    const since = roomMark(room(before));

    const summary = summarizeRoom(
      room([...before, prompt(4, maya, "Continue"), ...tool(5, "b", "edit", { path: "new.ts" })]),
      since,
    );

    expect(texts(summary.changes)).toEqual(["new.ts"]);
    expect(summary.people.find((line) => line.label === "Maya")).toMatchObject({
      text: "sent 1 prompt",
      detail: "Latest prompt: “Continue”",
    });
    expect(summary.through.seq).toBe(6);
  });

  it("counts a tool that started before the reader left and finished afterwards", () => {
    const [called, success] = tool(1, "a", "write", { path: "/workspace/repository/src/a.ts" });
    const since = roomMark(room([called]));
    const summary = summarizeRoom(room([called, success]), since);

    expect(texts(summary.changes)).toEqual(["src/a.ts"]);
  });
});

describe("late events", () => {
  const first = [prompt(1, maya, "Go"), ...tool(2, "a", "edit", { path: "a.ts" })];
  const late = [prompt(4, maya, "Also this"), ...tool(5, "b", "edit", { path: "b.ts" })];

  it("counts rows after the boundary and folds them in below the lines already shown", () => {
    const summary = summarizeRoom(room(first));
    const now = room([...first, ...late]);
    expect(countAfter(room(first).events, summary.through.seq)).toBe(0);
    expect(countAfter(now.events, summary.through.seq)).toBe(2);

    const updated = summarizeRoom(now);
    expect(texts(updated.changes)).toEqual(["a.ts", "b.ts"]);
    expect(countAfter(now.events, updated.through.seq)).toBe(0);
  });

  it("counts an existing row once when it receives a later result", () => {
    const [called, success] = tool(7, "c", "bash", { command: "pnpm test" });
    const boundary = roomMark(room([...first, called]));

    expect(countAfter(room([...first, called, success]).events, boundary.seq)).toBe(1);
  });
});

describe("requests still waiting", () => {
  const permission = {
    id: "perm",
    sessionID: "ses",
    action: "git push",
    resources: ["origin/fix"],
    status: "pending" as const,
    createdAt: at(3),
  };

  it("lists open questions and drops answered and dismissed ones", () => {
    const source = room([
      question(1, "answered", "Which port?"),
      question(2, "dismissed", "Which name?"),
      question(3, "open", "Which region?"),
      raw(4, "form.replied", { id: "answered", answer: { a: "80" } }),
      raw(5, "form.cancelled", { id: "dismissed" }),
    ]);

    expect(summarizeWaiting(source)).toEqual([
      expect.objectContaining({
        key: "question:open",
        text: "Which region?",
        eventID: "form:open",
      }),
    ]);
  });

  it("keeps a request the reader already saw, and marks only newer ones", () => {
    const events = [
      question(1, "old", "Old question"),
      raw(3, "permission.asked", { id: "perm", action: "git push" }),
    ];

    const lines = summarizeWaiting(room(events, { permissions: [permission] }), {
      seq: 2,
      at: at(2),
    });

    expect(lines.map(({ key, isNew }) => [key, isNew])).toEqual([
      ["question:old", false],
      ["permission:perm", true],
    ]);
    expect(lines[1].eventID).toBe("event-3");
  });

  it("drops a permission once someone decides it", () => {
    const source = room([], { permissions: [{ ...permission, status: "denied" }] });

    expect(summarizeWaiting(source)).toEqual([]);
  });
});

describe("decisions", () => {
  it("links the source event, then the recording, then nothing when neither is loaded", () => {
    const recorded = stored(5, {
      actor: maya,
      payload: { type: "decision", decisionID: "recorded", text: "Maya recorded a decision" },
    });

    const summary = summarizeRoom(
      room([prompt(4, maya, "Go"), recorded], {
        decisions: [
          decision("recorded", 5, { sourceEventID: "event-1" }),
          decision("sourced", 4, { sourceEventID: "event-4" }),
          decision("old", 1),
        ],
      }),
    );

    expect(summary.decisions.map(({ key, eventID }) => [key, eventID])).toEqual([
      ["decision:old", undefined],
      ["decision:sourced", "event-4"],
      ["decision:recorded", "event-5"],
    ]);
    expect(summary.people[0].text).toBe("sent 1 prompt, recorded 3 decisions");
  });

  it("links a decision to the row that merged its source event", () => {
    const source = room(tool(1, "call", "edit", { path: "a.ts" }), {
      decisions: [decision("sourced", 3, { sourceEventID: "event-2" })],
    });

    expect(source.events).toHaveLength(1);
    expect(summarizeRoom(source).decisions[0].eventID).toBe(source.events[0].id);
  });

  it("says when older decisions were not sent, unless the reader already saw past them", () => {
    const decisions = Array.from({ length: SNAPSHOT_DECISION_LIMIT }, (_, index) =>
      decision(String(index), index + 1),
    );

    expect(summarizeRoom(room([], { decisions })).decisionsTruncated).toBe(true);
    expect(summarizeRoom(room([], { decisions }), { seq: 0, at: at(50) }).decisionsTruncated).toBe(
      false,
    );
    expect(summarizeRoom(room([], { decisions: decisions.slice(1) })).decisionsTruncated).toBe(
      false,
    );
  });
});

describe("incomplete information", () => {
  it("names where the loaded history starts only when older events were left out", () => {
    const events = [prompt(101, maya, "Go")];

    expect(summarizeRoom(room(events, { olderEvents: true })).historyStart).toEqual({
      seq: 101,
      at: at(101),
    });
    expect(summarizeRoom(room(events)).historyStart).toBeUndefined();
  });

  it("does not claim files for failed edits, reads or commands", () => {
    const summary = summarizeRoom(
      room([
        ...tool(1, "a", "edit", { path: "failed.ts" }, "failed"),
        ...tool(3, "b", "read", { path: "read.ts" }),
        ...tool(5, "c", "shell", { command: "sed -i s/a/b/ hidden.ts" }),
      ]),
    );

    expect(summary.changes).toEqual([]);
    expect(summary.commands).toBe(1);
  });
});

describe("whether to interrupt the reader", () => {
  const since = { seq: 1, at: at(1) };

  it("ignores the reader's own activity and housekeeping events", () => {
    const own = prompt(2, sam, "My own prompt");
    const title = stored(3, { payload: { type: "session_title", text: "Titled" } });

    expect(summarizeRoom(room([own, title]), since).noteworthy).toBe(false);
    expect(summarizeRoom(room([own, prompt(4, maya, "Hi")]), since).noteworthy).toBe(true);
  });

  it("has nothing to show a first visitor to an unused room", () => {
    expect(summarizeRoom(room([])).noteworthy).toBe(false);
    expect(summarizeRoom(room([prompt(1, maya, "Go")])).noteworthy).toBe(true);
  });
});

describe("agent now", () => {
  const running = {
    id: "room",
    title: "Room",
    titleAuto: true,
    repository: "owner/repo",
    branch: "main",
    workspaceStatus: "ready" as const,
    agentStatus: "running" as const,
    model: "model",
    workspaceRevision: 0,
    publishedWorkspaceRevision: 0,
    autoPublishConfigured: false,
  };

  it("names the running tool, then the question that blocks it", () => {
    const [called] = tool(1, "a", "edit", { path: "a.ts" });

    expect(agentNow(room([called], { room: running })).text).toBe("Running edit");
    expect(agentNow(room([called, question(2, "q", "Which?")], { room: running }))).toMatchObject({
      text: "Waiting for an answer",
      eventID: "form:q",
    });
  });

  it("does not describe stale work once the agent stopped", () => {
    const [called] = tool(1, "a", "edit", { path: "a.ts" });

    expect(agentNow(room([called], { room: { ...running, agentStatus: "paused" } })).text).toBe(
      "Paused",
    );
  });
});
