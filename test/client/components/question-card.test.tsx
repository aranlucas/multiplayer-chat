// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QuestionCard } from "@/client/components/question-card";
import type { DisplayEvent } from "@/client/event-display";

afterEach(cleanup);

it("unlocks a rejected reply without losing the answer, and also unlocks a lost dismissal", () => {
  const question: DisplayEvent = {
    type: "question",
    title: "Choose a file",
    detail: "",
    sessionID: "session",
    formID: "form",
    status: "pending",
    fields: [
      { key: "file", title: "File", description: "", type: "string", options: [], custom: true },
    ],
  };

  const reply = vi.fn(() => true);
  const cancel = vi.fn(() => true);

  const card = (signal: number) => (
    <QuestionCard question={question} onReply={reply} onCancel={cancel} resetSignal={signal} />
  );

  const view = render(card(0));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "README.md" } });
  fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
  expect(reply).toHaveBeenCalledExactlyOnceWith("session", "form", { file: "README.md" });
  expect(screen.getByRole("button", { name: "Dismiss" })).toHaveProperty("disabled", true);
  view.rerender(card(1));
  expect(input).toHaveProperty("value", "README.md");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(cancel).toHaveBeenCalledExactlyOnceWith("session", "form");
  expect(screen.getByRole("button", { name: "Submit answer" })).toHaveProperty("disabled", true);
  view.rerender(card(2));
  expect(screen.getByRole("button", { name: "Submit answer" })).toHaveProperty("disabled", false);
});
