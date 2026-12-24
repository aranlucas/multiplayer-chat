import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ImplementationBrief as Brief, PermissionRequest } from "@/shared/protocol";
import type { DecisionForm } from "@/client/use-decision-form";
import { CollaborationRail } from "@/client/components/collaboration-rail";

const decisionForm: DecisionForm = {
  open: false,
  text: "",
  rationale: "",
  saving: false,
  linked: false,
  start: () => {},
  cancel: () => {},
  write: () => {},
  save: () => {},
};

const brief: Brief = {
  objective: "Ship a plan review workflow",
  constraints: ["Keep the room protocol compatible"],
  validation: ["Review state survives reload"],
  revision: 1,
  review: { status: "draft", round: 0 },
  reviewComments: [],
};

const permission: PermissionRequest = {
  id: "perm-1",
  sessionID: "ses_1",
  action: "shell",
  resources: ["src/worker.ts"],
  message: "Run a mutating shell command",
  status: "pending",
  createdAt: 1_700_000_000_000,
};

describe("CollaborationRail", () => {
  it("lists room permission requests with their approval controls", () => {
    const html = renderToStaticMarkup(
      <CollaborationRail
        participants={[]}
        queue={[]}
        permissions={[permission]}
        events={[]}
        canApprove
        onReply={() => {}}
        brief={brief}
        decisions={[]}
        onSelectEvent={() => {}}
        onUpdateBrief={() => true}
        decisionForm={decisionForm}
        onStartReview={() => true}
        onReviewComment={() => true}
        onResolveReview={() => true}
      />,
    );

    expect(html).toContain("Run a mutating shell command");
    expect(html).toContain("Approve once");
  });
});
