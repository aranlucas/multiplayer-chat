import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PermissionRequest } from "@/shared/protocol";
import { PermissionCard } from "@/client/components/permission-card";

function permission(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: "perm-1",
    sessionID: "ses_1",
    action: "shell",
    resources: ["src/worker.ts", "wrangler.json"],
    message: "Run a mutating shell command",
    status: "pending",
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function render(request: PermissionRequest, compact = false) {
  return renderToStaticMarkup(
    <PermissionCard permission={request} canApprove compact={compact} onReply={() => {}} />,
  );
}

describe("PermissionCard", () => {
  it("explains the approval when OpenCode provides no message or resources", () => {
    const html = render(permission({ resources: [], message: undefined }));
    expect(html).toContain("This side effect needs maintainer approval.");
    expect(html).not.toContain("<code>");
  });

  it("keeps scope details and both reply choices in compact cards", () => {
    const html = render(permission(), true);
    expect(html).toContain("shell");
    expect(html).toContain("Run a mutating shell command");
    expect(html).toContain("src/worker.ts");
    expect(html).toContain("wrangler.json");
    expect(html).toContain("Approve once");
    expect(html).toContain("Deny");
  });

  it("explains maintainer authority beside disabled compact contributor controls", () => {
    const html = renderToStaticMarkup(
      <PermissionCard permission={permission()} canApprove={false} compact onReply={() => {}} />,
    );

    expect(html).toContain("Needs maintainer approval");
    expect(html).toContain("Run a mutating shell command");
    expect(html).toContain("src/worker.ts");
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  it("shows a denied request with no reply choices", () => {
    const html = render(permission({ status: "denied" }));
    expect(html).toContain(">denied<");
    expect(html).not.toContain("Approve once");
    expect(html).not.toContain("Deny");
  });
});
