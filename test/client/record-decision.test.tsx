// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, type AppDependencies } from "@/client/app";
import { useRoom } from "@/client/use-room";
import type { JsonRecord } from "@/shared/json-value";
import {
  parseClientMessage,
  type ClientMessage,
  type Participant,
  type RoomDecision,
  type ServerMessage,
  type TimelineEvent,
} from "@/shared/protocol";
import { emptyBrief, idleRoom } from "@test/client/fixtures/room";

// The real client over a scripted connection; e2e/collaboration.e2e.ts covers the real room.

type DecisionMessage = Extract<ClientMessage, { type: "decision.create" }>;

type BriefMessage = Extract<ClientMessage, { type: "brief.update" }>;

const maya: Participant = {
  id: "guest:maya",
  name: "Maya",
  role: "maintainer",
  color: "blue",
  online: true,
  lastSeen: 1,
};

let sockets: FakeSocket[];

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;

  readyState = 1;

  readonly sent: DecisionMessage[] = [];

  readonly briefs: BriefMessage[] = [];

  constructor() {
    super();
    sockets.push(this);
  }

  send(data: string) {
    const message = parseClientMessage(JSON.parse(data));

    if (message.type === "decision.create") {
      this.sent.push(message);
    } else if (message.type === "brief.update") {
      this.briefs.push(message);
    }
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close"));
  }

  receive(message: ServerMessage) {
    act(() => {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
    });
  }
}

const dependencies: AppDependencies = {
  useRoom,
  usePreviewHandoff: () => ({ transitioning: false, error: undefined, retry: () => {} }),
  useGitHub: () => ({
    state: { configured: false, authenticated: false, creating: false },
    connect: () => {},
    createPullRequest: async () => {},
  }),
};

function agentEvent(seq: number, id: string, type: string, data: JsonRecord): TimelineEvent {
  return {
    seq,
    id,
    kind: "opencode",
    createdAt: seq,
    payload: {
      type: "raw",
      event: { type, data: { sessionID: "ses", assistantMessageID: "msg", ...data } },
    },
  };
}

const edit = { callID: "call", tool: "edit", input: { path: "src/draft.ts" } };

const editEvents = [
  agentEvent(1, "called", "session.tool.called", edit),
  agentEvent(2, "succeeded", "session.tool.success", edit),
];

function decision(text: string, sourceEventID?: string): RoomDecision {
  return { id: text, text, sourceEventID, actor: maya, createdAt: 3 };
}

function snapshot(events: TimelineEvent[], decisions: RoomDecision[] = []): ServerMessage {
  return {
    type: "snapshot",
    room: idleRoom({ title: "Drafts" }),
    viewer: { participant: maya, canPrompt: true, canManage: true },
    models: [],
    participants: [maya],
    events,
    permissions: [],
    queue: [],
    brief: emptyBrief(),
    decisions,
  };
}

function connect(events: TimelineEvent[] = editEvents, decisions: RoomDecision[] = []) {
  const socket = sockets.at(-1);

  if (!socket) {
    throw new Error("The app has not connected");
  }

  act(() => {
    socket.dispatchEvent(new Event("open"));
  });
  socket.receive(snapshot(events, decisions));

  return socket;
}

function join(events?: TimelineEvent[], decisions?: RoomDecision[]) {
  render(
    <App
      bootstrap={{
        roomID: "room-1",
        controlOrigin: "https://relay.test",
        identity: { id: "maya", name: "Maya", role: "maintainer" },
      }}
      dependencies={dependencies}
    />,
  );

  return connect(events, decisions);
}

function region(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);

  if (!element) {
    throw new Error(`Nothing matches ${selector}`);
  }

  return within(element);
}

const tabs = () => region(".mobile-tabs");

const phoneBrief = () => region("main");

const rail = () => region(".collaboration-rail");

const selectRow = (text: string) => fireEvent.click(region(".activity-rail").getByText(text));

const field = (name: RegExp) => rail().queryByRole<HTMLTextAreaElement>("textbox", { name });

const typed = () => [field(/^Decision/)?.value, field(/^Why/)?.value];

const alerts = () => screen.queryAllByRole("alert").map((alert) => alert.textContent);

const record = () => fireEvent.click(rail().getByRole("button", { name: /^Record/ }));

function write(text: string, rationale = "Two people share a browser") {
  if (!field(/^Decision/)) {
    record();
  }

  fireEvent.change(rail().getByRole("textbox", { name: /^Decision/ }), { target: { value: text } });
  fireEvent.change(rail().getByRole("textbox", { name: /^Why/ }), { target: { value: rationale } });
}

const kept = ["Keep drafts per person", "Two people share a browser"];

beforeEach(() => {
  sockets = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe("the event a decision links to", () => {
  it("is one the room stored when the selected row merges a tool call's events", () => {
    const socket = join();
    selectRow("edit");
    write("Keep drafts per person");
    record();

    expect(socket.sent).toMatchObject([
      { type: "decision.create", text: "Keep drafts per person", sourceEventID: "called" },
    ]);
  });

  it("is left out, with no promise of a link, when the selected row is not loaded", () => {
    sessionStorage.setItem("relay:room-1:selected", "tool:ses:msg:long-gone");
    const socket = join();
    write("Keep drafts per person");
    expect(rail().queryByText(/Linked to selected/)).toBeNull();
    record();

    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0].sourceEventID).toBeUndefined();
  });

  it("leads back to the row that merged it", () => {
    join(editEvents, [decision("Keep drafts per person", "succeeded")]);
    fireEvent.click(rail().getByRole("button", { name: "View source" }));

    expect(document.querySelector(".transcript-event.is-selected")?.textContent).toContain(
      "src/draft.ts",
    );
  });
});

describe("a decision being saved", () => {
  it("closes the form once the room confirms it, not before", () => {
    const socket = join();
    write("Keep drafts per person");
    record();
    expect(typed()).toEqual(kept);

    socket.receive({ type: "ack", requestID: socket.sent[0].requestID });
    expect(field(/^Decision/)).toBeNull();
    record();
    expect(typed()).toEqual(["", ""]);
  });

  it("keeps the text and says why beside it when the room refuses", () => {
    const socket = join();
    write("Keep drafts per person");
    record();
    socket.receive({
      type: "error",
      message: "Only maintainers can record decisions",
      requestID: socket.sent[0].requestID,
    });

    expect(typed()).toEqual(kept);
    expect(rail().getByRole("alert").textContent).toBe("Only maintainers can record decisions");
    // Said once, not repeated in the room-wide message.
    expect(alerts()).toHaveLength(1);

    record();
    expect(socket.sent).toHaveLength(2);
    socket.receive({ type: "ack", requestID: socket.sent[1].requestID });
    expect(field(/^Decision/)).toBeNull();
    expect(alerts()).toEqual([]);
  });

  it("is sent once however often the button is pressed", () => {
    const socket = join();
    write("Keep drafts per person");
    const button = rail().getByRole("button", { name: "Record decision" });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.submit(document.querySelector(".collaboration-rail .decision-form") ?? button);

    expect(socket.sent).toHaveLength(1);
  });

  it("is not failed by someone else's refusal, and an error without a request still shows", () => {
    const socket = join();
    write("Keep drafts per person");
    record();
    socket.receive({ type: "error", message: "Prompt is empty", requestID: "another-request" });
    socket.receive({ type: "error", message: "An older server said no" });
    expect(typed()).toEqual(kept);
    expect(rail().queryByRole("alert")).toBeNull();
    expect(alerts()).toEqual(["An older server said no"]);

    socket.receive({ type: "ack", requestID: socket.sent[0].requestID });
    expect(field(/^Decision/)).toBeNull();
  });

  it("keeps the text when the connection drops before the answer, through the reconnect", () => {
    vi.useFakeTimers();
    const socket = join();
    write("Keep drafts per person");
    record();
    act(() => socket.close());

    expect(typed()).toEqual(kept);
    expect(rail().getByRole("alert").textContent).toMatch(/connection dropped/i);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(sockets).toHaveLength(2);
    connect();
    expect(typed()).toEqual(kept);
  });

  it("keeps the text when there is no connection to send it on", () => {
    vi.useFakeTimers();
    const socket = join();
    write("Keep drafts per person");
    act(() => socket.close());
    record();

    expect(socket.sent).toEqual([]);
    expect(typed()).toEqual(kept);
    expect(rail().getByRole("alert").textContent).toMatch(/reconnecting/i);
  });

  it("stops waiting for a silent room, but still accepts its late answer", () => {
    vi.useFakeTimers();
    const socket = join();
    write("Keep drafts per person");
    record();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(typed()).toEqual(kept);
    expect(rail().getByRole("alert").textContent).toMatch(/not confirmed/i);

    socket.receive({ type: "ack", requestID: socket.sent[0].requestID });
    expect(field(/^Decision/)).toBeNull();
  });

  it("does not let a late answer discard text written since", () => {
    vi.useFakeTimers();
    const socket = join();
    write("Keep drafts per person");
    record();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    write("Keep drafts per person and room");
    socket.receive({ type: "ack", requestID: socket.sent[0].requestID });

    expect(typed()).toEqual(["Keep drafts per person and room", "Two people share a browser"]);
    expect(rail().queryByRole("alert")).toBeNull();
  });

  it("asks for words instead of sending a blank decision", () => {
    const socket = join();
    write("   ");
    fireEvent.submit(document.querySelector(".collaboration-rail .decision-form") ?? document);

    expect(socket.sent).toEqual([]);
    expect(typed()).toEqual(["   ", "Two people share a browser"]);
    expect(rail().getByRole("alert").textContent).toMatch(/write the decision/i);
  });

  it("brings the form back if it was closed before the room refused", () => {
    const socket = join();
    write("Keep drafts per person");
    record();
    fireEvent.click(rail().getByRole("button", { name: "Cancel decision" }));
    socket.receive({ type: "error", message: "No", requestID: socket.sent[0].requestID });

    expect(typed()).toEqual(kept);
  });
});

function editBrief(panel: ReturnType<typeof region>, text: string) {
  fireEvent.click(panel.getByRole("button", { name: "Edit implementation brief" }));
  fireEvent.change(panel.getByRole("textbox", { name: /^Constraints/ }), {
    target: { value: text },
  });
}

const saveBrief = () => fireEvent.click(rail().getByRole("button", { name: "Save brief" }));

describe("a brief being edited", () => {
  it("stays open with its text until the room accepts it", () => {
    const socket = join();
    editBrief(rail(), "Keep the protocol compatible");
    saveBrief();
    socket.receive({
      type: "error",
      message: "Brief constraints are invalid",
      requestID: socket.briefs[0].requestID,
    });

    expect(field(/^Constraints/)?.value).toBe("Keep the protocol compatible");
    expect(alerts()).toEqual(["Brief constraints are invalid"]);

    saveBrief();
    socket.receive({ type: "ack", requestID: socket.briefs[1].requestID });
    expect(field(/^Constraints/)).toBeNull();
    expect(alerts()).toEqual([]);
  });

  it("keeps its text when the connection drops before the answer", () => {
    const socket = join();
    editBrief(rail(), "Keep the protocol compatible");
    saveBrief();
    act(() => socket.close());

    expect(field(/^Constraints/)?.value).toBe("Keep the protocol compatible");
    expect(rail().getByRole("alert").textContent).toMatch(/connection dropped/i);
  });

  it("survives a look at the conversation on a phone", () => {
    join();
    fireEvent.click(tabs().getByRole("button", { name: /Brief/ }));
    editBrief(phoneBrief(), "Keep the protocol compatible");
    fireEvent.click(tabs().getByRole("button", { name: /Transcript|Chat|Room/ }));
    fireEvent.click(tabs().getByRole("button", { name: /Brief/ }));

    expect(
      phoneBrief().getByRole<HTMLTextAreaElement>("textbox", { name: /^Constraints/ }).value,
    ).toBe("Keep the protocol compatible");
  });
});

it("keeps a decision being written on a phone while its author checks the conversation", async () => {
  join();
  fireEvent.click(tabs().getByRole("button", { name: /Brief/ }));
  fireEvent.click(phoneBrief().getByRole("button", { name: "Record" }));
  fireEvent.change(phoneBrief().getByRole("textbox", { name: /^Decision/ }), {
    target: { value: "Keep drafts per person" },
  });
  fireEvent.click(tabs().getByRole("button", { name: /Transcript|Chat|Room/ }));
  fireEvent.click(tabs().getByRole("button", { name: /Brief/ }));

  await waitFor(() =>
    expect(
      phoneBrief().getByRole<HTMLTextAreaElement>("textbox", { name: /^Decision/ }).value,
    ).toBe("Keep drafts per person"),
  );
});
