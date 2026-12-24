import type { JsonRecord } from "@/shared/json-value";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceInfo } from "@/server/workspace";
import {
  drainSimulatedQueue,
  extractSearchTerm,
  runSimulatedTurn,
  type SimulatedWorkspace,
} from "@/server/simulation-runner";

interface WorkspaceOverrides {
  info?: Partial<WorkspaceInfo>;
  search?: SimulatedWorkspace["search"];
  diff?: SimulatedWorkspace["diff"];
}

function workspaceStub(overrides: WorkspaceOverrides = {}) {
  const search = vi.fn<(query: string) => Promise<string>>(
    overrides.search ?? (() => Promise.resolve("src/server/agent-room.ts:10: WebSocket")),
  );

  const diff = vi.fn<() => Promise<string>>(
    overrides.diff ?? (() => Promise.resolve("Working tree is clean.")),
  );

  return {
    search,
    diff,
    workspace: {
      ensureReady: () =>
        Promise.resolve({
          repository: "aranlucas/multiplayer-chat",
          branch: "main",
          commitSHA: "abcdef1234567890",
          directory: "/workspace/repository",
          ...overrides.info,
        }),
      search,
      diff,
    },
  };
}

describe("extractSearchTerm", () => {
  it("prefers CamelCase and path-like tokens over stopwords", () => {
    expect(extractSearchTerm("Investigate the WebSocket reconnect")).toBe("WebSocket");
    expect(extractSearchTerm("find agent-room.ts in the repository")).toBe("agent-room.ts");
  });

  it("skips stopwords then falls back to WebSocket", () => {
    expect(extractSearchTerm("look for reconnect")).toBe("reconnect");
    expect(extractSearchTerm("where is the implementation")).toBe("WebSocket");
    expect(extractSearchTerm("")).toBe("WebSocket");
  });
});

describe("runSimulatedTurn", () => {
  it("searches and diffs the workspace, then plays back the scripted events", async () => {
    const { workspace, search, diff } = workspaceStub();
    const payloads: Array<JsonRecord> = [];

    await runSimulatedTurn({
      prompt: "Investigate the WebSocket reconnect",
      workspace,
      emitEvent: (payload) => {
        payloads.push(payload);
      },
      wait: async () => {},
    });

    expect(search).toHaveBeenCalledWith("WebSocket");
    expect(diff).toHaveBeenCalledOnce();
    expect(payloads.slice(0, -1)).toMatchObject([
      { type: "reasoning" },
      { type: "tool", status: "running" },
      {
        type: "tool",
        status: "completed",
        output: "src/server/agent-room.ts:10: WebSocket",
      },
      {
        type: "tool",
        status: "completed",
        output: "Working tree is clean.",
      },
    ]);
    expect(payloads.at(-1)?.type).toBe("text");
    expect(payloads.at(-1)?.text).toMatch(/abcdef123456.*Workers-native GitHub snapshot/);
  });

  it("labels a GitHub snapshot workspace and a no-match search", async () => {
    const search = vi.fn<(query: string) => Promise<string>>(() =>
      Promise.resolve("No matches found."),
    );

    const { workspace } = workspaceStub({
      info: { directory: "github://aranlucas/multiplayer-chat@abcdef1234567890" },
      search,
    });

    const payloads: Array<JsonRecord> = [];

    await runSimulatedTurn({
      prompt: "find reconnect",
      workspace,
      emitEvent: (payload) => {
        payloads.push(payload);
      },
      wait: async () => {},
    });

    expect(search).toHaveBeenCalledWith("reconnect");
    expect(payloads[2]).toEqual({
      type: "tool",
      tool: "bash",
      status: "completed",
      summary: "No matches",
      output: "No matches found.",
    });
    expect(payloads[4].type).toBe("text");
    expect(payloads[4].text).toContain("Workers-native GitHub snapshot");
  });

  it("does not emit events when workspace search fails", async () => {
    const search = vi
      .fn<(query: string) => Promise<string>>()
      .mockRejectedValue(new Error("Repository search failed"));

    const { workspace, diff } = workspaceStub({ search });
    const emitEvent = vi.fn();
    const delay = vi.fn(async () => {});

    await expect(
      runSimulatedTurn({
        prompt: "Investigate WebSocket",
        workspace,
        emitEvent,
        wait: delay,
      }),
    ).rejects.toThrow("Repository search failed");
    expect(diff).not.toHaveBeenCalled();
    expect(emitEvent).not.toHaveBeenCalled();
    expect(delay).not.toHaveBeenCalled();
  });

  it("stops the playback when a later emit fails", async () => {
    const { workspace } = workspaceStub();

    const emitEvent = vi.fn((payload: JsonRecord) => {
      if (payload.status === "running") {
        throw new Error("broadcast failed");
      }
    });

    await expect(
      runSimulatedTurn({
        prompt: "Investigate WebSocket",
        workspace,
        emitEvent,
        wait: async () => {},
      }),
    ).rejects.toThrow("broadcast failed");
    expect(emitEvent).toHaveBeenCalledTimes(2);
  });
});

describe("drainSimulatedQueue", () => {
  it("consumes each queued prompt before running that turn", async () => {
    const queue = [
      { eventID: "q1", text: "first follow-up" },
      { eventID: "q2", text: "second follow-up" },
    ];

    const order: string[] = [];

    await drainSimulatedQueue({
      nextQueuedPrompt: () => queue[0],
      consumeQueuedPrompt: (eventID) => {
        order.push(`consume:${eventID}`);
        queue.shift();
      },
      runTurn: (text) => {
        order.push(`turn:${text}`);

        return Promise.resolve();
      },
    });

    expect(order).toEqual([
      "consume:q1",
      "turn:first follow-up",
      "consume:q2",
      "turn:second follow-up",
    ]);
  });

  it("leaves later prompts queued when a turn fails", async () => {
    const queue = [
      { eventID: "q1", text: "first follow-up" },
      { eventID: "q2", text: "second follow-up" },
    ];

    const consumed: string[] = [];

    await expect(
      drainSimulatedQueue({
        nextQueuedPrompt: () => queue[0],
        consumeQueuedPrompt: (eventID) => {
          consumed.push(eventID);
          queue.shift();
        },
        runTurn: () => Promise.reject(new Error("simulated turn failed")),
      }),
    ).rejects.toThrow("simulated turn failed");

    expect(consumed).toEqual(["q1"]);
    expect(queue).toEqual([{ eventID: "q2", text: "second follow-up" }]);
  });
});
