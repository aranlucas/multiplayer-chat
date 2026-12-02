import { handoffClientStateSchema, validateHandoffClientState } from "@/shared/handoff";
import { ZodError } from "zod";
import { describe, expect, it } from "vitest";
import { parseJsonRecord, jsonRecord } from "@/shared/json-value";
import { parseClientMessage, parseServerMessage } from "@/shared/protocol";
import { parseWorkspaceChanges, MAX_WORKSPACE_FILE_BYTES } from "@/shared/workspace-change";
import { textValue } from "@/shared/text-value";

describe("validated wire boundaries", () => {
  it("preserves future JSON event fields and optional in-memory object properties", () => {
    const value = {
      type: "future.event",
      data: {
        nested: [{ label: "x", enabled: true, count: 0, absent: undefined }],
        extension: null,
      },
    };

    const record = parseJsonRecord(value);
    expect(record).toStrictEqual(value);
    const serialized = JSON.stringify(record);
    expect(JSON.parse(serialized)).toStrictEqual({
      type: "future.event",
      data: { nested: [{ label: "x", enabled: true, count: 0 }], extension: null },
    });
  });
  it.each([
    new Date(),
    new Map(),
    { value: 1n },
    { value: () => 1 },
    { value: [undefined] },
    { value: Number.NaN },
  ])("rejects non-JSON extensions %#", (value) => {
    expect(() => parseJsonRecord(value)).toThrow(ZodError);
  });
  it("does not treat primitive or array extension values as records", () => {
    expect(jsonRecord(["x"])).toEqual({});
    expect(jsonRecord(null)).toEqual({});
    expect(textValue({ toString: "not executable" })).toBe("");
  });
  it("rejects malformed server events before updating room state", () => {
    expect(() =>
      parseServerMessage(
        JSON.stringify({
          type: "event",
          event: { seq: "1", id: "e", kind: "system", createdAt: 1, payload: { text: "hello" } },
        }),
      ),
    ).toThrow(ZodError);
    expect(() =>
      parseServerMessage('{"type":"presence","participants":[{"id":"p","role":"admin"}]}'),
    ).toThrow(ZodError);
  });
  it("preserves prompt normalization and missing or invalid request IDs", () => {
    expect(
      parseClientMessage({ type: "prompt", text: " \0 hi ", delivery: "queue", requestID: 123 }),
    ).toEqual({ type: "prompt", text: "\0 hi", delivery: "queue", requestID: undefined });
    expect(parseClientMessage({ type: "ping", unused: "extension" })).toEqual({ type: "ping" });
  });
  it("enforces answer limits and rejects object coercion", () => {
    const message = { type: "question.reply", sessionID: "s", formID: "f" };
    expect(() =>
      parseClientMessage({ ...message, answer: { q0: Array.from({ length: 21 }, () => "x") } }),
    ).toThrow(ZodError);
    expect(() => parseClientMessage({ ...message, answer: { q0: "x".repeat(2_001) } })).toThrow(
      ZodError,
    );
    expect(() => parseClientMessage({ ...message, answer: { q0: { text: "x" } } })).toThrow(
      ZodError,
    );
    expect(parseClientMessage({ ...message, answer: { q0: [], q1: "" } })).toMatchObject({
      answer: { q0: [], q1: "" },
    });
  });
  it("rejects unsafe checkpoint paths and oversized UTF-8 content", () => {
    expect(() => parseWorkspaceChanges([{ path: "../secret", content: "x" }])).toThrow(ZodError);
    expect(() =>
      parseWorkspaceChanges([
        { path: "file", content: "é".repeat(MAX_WORKSPACE_FILE_BYTES / 2 + 1) },
      ]),
    ).toThrow("Invalid changed file content");
    expect(() => parseWorkspaceChanges([{ path: "file", content: { text: "x" } }])).toThrow(
      ZodError,
    );
    expect(parseWorkspaceChanges([{ path: "file", content: null }])).toEqual([
      { path: "file", content: null },
    ]);
  });
});

describe("handoff client state boundary", () => {
  it("retains usable draft fields when optional navigation state is malformed", () => {
    const decoded = handoffClientStateSchema.parse({
      draft: "unsent",
      selectedID: 42,
      mobileTab: "unknown",
    });

    expect(validateHandoffClientState(decoded)).toEqual({
      draft: "unsent",
      selectedID: undefined,
      mobileTab: "transcript",
    });
  });

  it("limits saved text and preserves valid navigation tabs", () => {
    const result = validateHandoffClientState({
      draft: "x".repeat(8_001),
      selectedID: "e".repeat(201),
      mobileTab: "queue",
    });

    expect(result).toEqual({
      draft: "x".repeat(8_000),
      selectedID: "e".repeat(200),
      mobileTab: "queue",
    });
    expect(validateHandoffClientState({ mobileTab: "people" })?.mobileTab).toBe("people");
  });
});
