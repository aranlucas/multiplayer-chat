// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ActivityRail } from "@/client/components/activity-rail";
import { Transcript } from "@/client/components/transcript";
import { coalesceTimelineEvents, snapshotRows, type RoomEvent } from "@/client/coalesce-events";
import type { JsonRecord } from "@/shared/json-value";
import type { TimelineEvent } from "@/shared/protocol";

afterEach(cleanup);

const noop = () => {};

const accept = () => true;

function native(seq: number, type: string, data: JsonRecord): TimelineEvent {
  return {
    seq,
    id: `event-${seq}`,
    kind: "opencode",
    createdAt: seq,
    payload: { type: "raw", event: { type, data: { sessionID: "s", ...data } } },
  };
}

const form = { id: "f", sessionID: "s", metadata: { kind: "question" }, fields: [] };

const history = [
  native(1, "session.text.ended", { assistantMessageID: "a", ordinal: 0, text: "Done." }),
  native(2, "session.tool.called", { assistantMessageID: "a", callID: "c", tool: "shell" }),
  native(3, "session.tool.success", { assistantMessageID: "a", callID: "c", content: [] }),
  native(4, "form.created", { form }),
  native(5, "form.replied", { id: "f", answer: {} }),
];

function token(seq: number, delta: string) {
  return native(seq, "session.text.delta", { assistantMessageID: "b", ordinal: 0, delta });
}

it("keeps finished rows as they are while a reply streams, and still updates them when they change", () => {
  const before = snapshotRows(history);
  const streaming = coalesceTimelineEvents([...before, token(6, "Hel")]);
  const after = coalesceTimelineEvents([...streaming, token(6, "lo")]);

  expect(before).toHaveLength(3);
  expect(after).toHaveLength(4);

  for (const [index, row] of before.entries()) {
    expect(after[index]).toBe(row);
  }

  expect(after[3]).not.toBe(streaming[3]);
  expect(after[3].payload).toMatchObject({ event: { data: { delta: "Hello" } } });

  const failed = native(7, "session.tool.failed", {
    assistantMessageID: "a",
    callID: "c",
    error: "boom",
  });

  const changed = coalesceTimelineEvents([...after, failed]);
  expect(changed[1]).not.toBe(after[1]);
  expect(changed[1].payload).toMatchObject({ event: { type: "session.tool.failed" } });
});

const room = (events: RoomEvent[]) => (
  <>
    <ActivityRail events={events} onSelect={noop} />
    <Transcript
      events={events}
      canApprove={false}
      onReply={noop}
      onQuestionReply={accept}
      onQuestionCancel={accept}
    />
  </>
);

it("does not render the history again for each streamed token", () => {
  let reads = 0;

  const finished: RoomEvent = {
    seq: 1,
    id: "finished",
    kind: "system",
    createdAt: 1,
    get payload() {
      reads += 1;

      return { text: "Finished work" };
    },
  };

  const { rerender, container } = render(room([finished, token(2, "Hel")]));
  const initial = reads;
  expect(initial).toBeGreaterThan(0);

  rerender(room([finished, token(2, "Hello")]));

  expect(container.querySelector(".transcript")?.textContent).toContain("Hello");
  expect(reads).toBe(initial);
});
