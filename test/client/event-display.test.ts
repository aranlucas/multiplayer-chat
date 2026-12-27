import type { JsonRecord } from "@/shared/json-value";
import { describe, expect, it } from "vitest";
import { displayEvent } from "@/client/event-display";
import type { TimelineEvent } from "@/shared/protocol";
import { questionFormEvent } from "@test/client/fixtures/question-form";

function rawToolEvent(tool: string, input: JsonRecord) {
  return {
    seq: 1,
    id: "event",
    kind: "opencode",
    createdAt: 1,
    payload: {
      type: "raw",
      event: { type: "session.tool.called", data: { tool, input } },
    },
  } satisfies TimelineEvent;
}

describe("tool event display", () => {
  it("presents the shell compatibility alias as Bash", () => {
    expect(displayEvent(rawToolEvent("shell", { command: "pnpm test" }))).toMatchObject({
      title: "bash",
      detail: "$ pnpm test",
    });
  });

  it("keeps both the display summary and copyable command after a direct tool succeeds", () => {
    expect(
      displayEvent({
        ...rawToolEvent("bash", { command: "pnpm typecheck" }),
        payload: {
          type: "raw",
          event: {
            type: "session.tool.success",
            data: {
              tool: "bash",
              input: { command: "pnpm typecheck" },
              executed: false,
              content: [{ type: "text", text: "passed" }],
            },
          },
        },
      }),
    ).toMatchObject({
      title: "bash",
      detail: "$ pnpm typecheck",
      command: "pnpm typecheck",
      output: "passed",
      status: "completed",
    });
  });

  it("does not expose exact replacement contents in edit cards", () => {
    expect(
      displayEvent(
        rawToolEvent("edit", {
          filePath: "src/index.ts",
          oldString: "secret old content",
          newString: "secret new content",
        }),
      ),
    ).toMatchObject({ title: "edit", detail: "Editing src/index.ts" });
  });

  it("summarizes an edit that names its file with path instead of filePath", () => {
    expect(
      displayEvent(
        rawToolEvent("edit", {
          path: "src/index.ts",
          oldString: "secret old content",
          newString: "secret new content",
        }),
      ),
    ).toMatchObject({ title: "edit", detail: "Editing src/index.ts" });
  });

  it("treats SDK error statuses as failed tools", () => {
    expect(
      displayEvent({
        seq: 1,
        id: "event",
        kind: "opencode",
        createdAt: 1,
        payload: { type: "tool", tool: "bash", status: "error" },
      }),
    ).toMatchObject({ title: "bash", status: "failed" });
  });

  it("exposes the command for the shell alias as Bash", () => {
    expect(
      displayEvent({
        ...rawToolEvent("shell", { command: "pnpm test" }),
        payload: {
          type: "raw",
          event: {
            type: "session.tool.success",
            data: {
              tool: "shell",
              input: { command: "pnpm test" },
              executed: false,
              content: [{ type: "text", text: "passed" }],
            },
          },
        },
      }),
    ).toMatchObject({
      title: "bash",
      status: "completed",
      command: "pnpm test",
    });
  });

  it("does not expose a copyable command for non-Bash tools", () => {
    const display = displayEvent(
      rawToolEvent("edit", {
        filePath: "src/index.ts",
        oldString: "old",
        newString: "new",
      }),
    );

    expect(display).toMatchObject({ title: "edit" });
    expect("command" in display ? display.command : undefined).toBeUndefined();
  });

  it("summarizes a question tool call with the actual prompt", () => {
    expect(
      displayEvent(
        rawToolEvent("question", {
          questions: [
            {
              question: "What specific changes would you like made to the README?",
              header: "README updates",
              options: [],
              multiple: true,
            },
          ],
        }),
      ),
    ).toMatchObject({
      type: "tool",
      title: "question",
      detail: "What specific changes would you like made to the README?",
    });
  });
});

describe("question form display", () => {
  it("turns the OpenCode question form into an interactive display model", () => {
    expect(displayEvent(questionFormEvent)).toMatchObject({
      type: "question",
      title: "OpenCode has a question",
      formID: "frm_1",
      sessionID: "ses_1",
      status: "pending",
      fields: [
        {
          title: "README updates",
          type: "multiselect",
          custom: true,
          options: [{ label: "Document API/protocol" }],
        },
      ],
    });
  });
});
