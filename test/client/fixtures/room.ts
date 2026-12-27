import type { ImplementationBrief, RoomInfo } from "@/shared/protocol";

/** An idle room with a ready workspace. Pass only the fields a test cares about. */
export function idleRoom(overrides: Partial<RoomInfo> = {}): RoomInfo {
  return {
    id: "room-1",
    title: "Relay",
    titleAuto: true,
    repository: "owner/repo",
    branch: "main",
    workspaceStatus: "ready",
    agentStatus: "idle",
    model: "model",
    workspaceRevision: 0,
    publishedWorkspaceRevision: 0,
    autoPublishConfigured: false,
    ...overrides,
  };
}

/** A new brief, built fresh on every call so tests cannot share nested arrays. */
export function emptyBrief(): ImplementationBrief {
  return {
    objective: "",
    constraints: [],
    validation: [],
    revision: 0,
    review: { status: "draft", round: 0 },
    reviewComments: [],
  };
}
