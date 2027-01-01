import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ImplementationBrief as Brief, PermissionRequest } from "@/shared/protocol";
import { briefForm } from "@test/client/fixtures/brief-form";
import { decisionForm } from "@test/client/fixtures/decision-form";
import { CollaborationRail } from "@/client/components/collaboration-rail";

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
        briefProps={{
          brief,
          decisions: [],
          canEdit: true,
          decisionForm,
          onSelectEvent: () => {},
          briefForm,
          onStartReview: () => true,
          onReviewComment: () => true,
          onResolveReview: () => true,
        }}
      />,
    );

    expect(html).toContain("Run a mutating shell command");
    expect(html).toContain("Approve once");
  });
});
