// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatchUpSource } from "@/client/catch-up";
import { createCatchUpSession, readSeen, RETURN_AFTER, writeSeen } from "@/client/catch-up-session";
import type { TimelineEvent } from "@/shared/protocol";

const key = "seen";

const here = { synced: true, visible: true };

const hidden = { synced: true, visible: false };

const dropped = { synced: false, visible: true };

function room(prompts: number): CatchUpSource {
  const events = Array.from({ length: prompts }, (_, index): TimelineEvent => ({
    seq: index + 1,
    id: `event-${index + 1}`,
    kind: "prompt",
    createdAt: index + 1,
    actor: { id: "maya", name: "Maya", role: "maintainer", color: "blue" },
    payload: { text: `Prompt ${index + 1}` },
  }));

  return {
    room: undefined,
    viewer: undefined,
    events,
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
  };
}

const start = (handedOff = false) => createCatchUpSession({ storageKey: key, handedOff });

/** Someone up to date with a one-prompt room. */
function present() {
  writeSeen(key, { seq: 1, at: 1 });
  const session = start();
  session.observe(room(1), here);

  return session;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("arriving", () => {
  it("shows a first-time joiner the whole room and nothing in an unused room", () => {
    const joiner = start();
    joiner.observe(room(3), here);
    expect(joiner.getView()).toMatchObject({ baseline: undefined, summary: { since: undefined } });

    localStorage.clear();
    const creator = start();
    creator.observe(room(0), here);
    creator.observe(room(3), here);
    expect(creator.getView()).toBeUndefined();
  });

  it("waits for the snapshot before deciding", () => {
    const session = start();
    session.observe(room(0), dropped);
    session.observe(room(2), here);

    expect(session.getView()?.summary.through.seq).toBe(2);
  });

  it("starts where the reader left off, and stays quiet when nothing changed", () => {
    writeSeen(key, { seq: 2, at: 2 });
    const unchanged = start();
    unchanged.observe(room(2), here);
    expect(unchanged.getView()).toBeUndefined();

    const changed = start();
    changed.observe(room(3), here);
    expect(changed.getView()?.summary).toMatchObject({ since: { seq: 2 }, through: { seq: 3 } });
  });

  it("treats a preview handoff without a mark as staying in the room", () => {
    const session = start(true);
    session.observe(room(3), here);

    expect(session.getView()).toBeUndefined();
    expect(readSeen(key)?.seq).toBe(3);
  });

  it("falls back to the whole room when the stored mark is unreadable", () => {
    localStorage.setItem(key, "{broken");
    const session = start();
    session.observe(room(1), here);

    expect(session.getView()?.summary.since).toBeUndefined();
  });
});

describe("leaving and returning", () => {
  it("never interrupts someone who stayed", () => {
    const session = present();
    vi.advanceTimersByTime(RETURN_AFTER * 10);
    session.observe(room(9), here);

    expect(session.getView()).toBeUndefined();
    expect(readSeen(key)?.seq).toBe(9);
  });

  it.each([
    ["a hidden tab", hidden],
    ["a lost connection", dropped],
  ])("summarizes a long absence through %s but not a short one", (_name, away) => {
    const session = present();
    session.observe(room(1), away);
    vi.advanceTimersByTime(RETURN_AFTER - 1);
    session.observe(room(2), here);
    expect(session.getView()).toBeUndefined();

    session.observe(room(2), away);
    vi.advanceTimersByTime(RETURN_AFTER);
    session.observe(room(4), here);
    expect(session.getView()?.summary).toMatchObject({ since: { seq: 2 }, through: { seq: 4 } });
  });

  it("counts a phone that wakes before noticing its dead socket as one absence", () => {
    const session = present();
    session.observe(room(1), hidden);
    vi.advanceTimersByTime(RETURN_AFTER);
    session.observe(room(1), here);
    session.observe(room(1), dropped);
    vi.advanceTimersByTime(1_000);
    session.observe(room(3), here);

    expect(session.getView()?.summary).toMatchObject({ since: { seq: 1 }, through: { seq: 3 } });
  });
});

describe("reading", () => {
  it("keeps the summary still while events arrive, and unread until it is dismissed", () => {
    writeSeen(key, { seq: 1, at: 1 });
    const session = start();
    session.observe(room(2), here);
    const { summary } = session.getView() ?? {};
    session.observe(room(5), here);
    expect(session.getView()?.summary).toBe(summary);
    expect(readSeen(key)?.seq).toBe(1);

    const reloaded = start();
    reloaded.observe(room(5), here);
    expect(reloaded.getView()?.summary).toMatchObject({ since: { seq: 1 }, through: { seq: 5 } });

    reloaded.dismiss(room(5));
    expect(reloaded.getView()).toBeUndefined();
    expect(readSeen(key)?.seq).toBe(5);
  });

  it("reopens from the same starting point and can widen to the whole room and back", () => {
    writeSeen(key, { seq: 1, at: 1 });
    const session = start();
    session.observe(room(2), here);
    session.dismiss(room(2));
    session.refresh(room(3));
    expect(session.getView()?.summary).toMatchObject({ since: { seq: 1 }, through: { seq: 3 } });

    session.refresh(room(3), "room");
    expect(session.getView()).toMatchObject({
      baseline: { seq: 1 },
      summary: { since: undefined },
    });
    session.refresh(room(3));
    expect(session.getView()?.summary.since?.seq).toBe(1);
  });

  it("brings back a summary that was set aside, with everything still unread", () => {
    writeSeen(key, { seq: 1, at: 1 });
    const session = start();
    session.observe(room(2), here);
    session.setAside();
    expect(session.getView()).toMatchObject({ aside: true, summary: { through: { seq: 2 } } });

    session.observe(room(2), hidden);
    vi.advanceTimersByTime(RETURN_AFTER);
    session.observe(room(4), here);
    expect(session.getView()).toMatchObject({
      aside: false,
      summary: { since: { seq: 1 }, through: { seq: 4 } },
    });
  });

  it("does not replace a summary that is still on screen", () => {
    const session = start();
    session.observe(room(2), here);
    session.observe(room(2), hidden);
    vi.advanceTimersByTime(RETURN_AFTER);
    session.observe(room(4), here);

    expect(session.getView()?.summary.through.seq).toBe(2);
  });
});
