import { exports, env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { sessionCookie } from "./fixtures/sign-in";
import { createMockSharedAuth, MOCK_ISSUER } from "./fixtures/mock-shared-auth";
import { beginSignIn } from "@/server/shared-auth";

it.each([
  { missingToken: true },
  { scope: "openid" },
  { iss: "wrong" },
  { aud: "wrong" },
  { exp: 1 },
  { untrustedKey: true },
  { nonce: "wrong" },
  { nonce: null },
])("rejects an invalid ID token %j", async (override) => {
  const cookie = await sessionCookie("first", override);
  expect(cookie).not.toContain("session_token=");
  expect(await env.AUTH_DB.prepare("SELECT count(*) FROM session").first("count(*)")).toBe(0);
});

it.each([
  ["https://wrong.test", "RS256"],
  [MOCK_ISSUER, "RS384"],
  [MOCK_ISSUER, "ES256"],
])("rejects discovery %s %s", async (issuer, algorithm) => {
  const mock = createMockSharedAuth(issuer, algorithm);

  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) => mock.respond(new Request(input, init)));

  try {
    await expect(
      beginSignIn(
        new Request("http://localhost/api/auth/start"),
        {
          AUTH_DB: env.AUTH_DB,
          AUTH_CLIENT_ID: "relay-test-client",
          AUTH_CLIENT_SECRET: "synthetic",
          BETTER_AUTH_URL: "http://localhost",
          BETTER_AUTH_SECRET: "synthetic-secret-for-test-only-123456789",
        },
        "/",
      ),
    ).rejects.toThrow("Unexpected Sidequest issuer or signing algorithm");
  } finally {
    spy.mockRestore();
  }
});

it("denies publication without an allowlisted session even with GitHub cookies", async () => {
  for (const [cookie, status] of [
    ["relay_github_session=fake", 401],
    [await sessionCookie("First"), 403],
    [await sessionCookie("owner"), 401],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Exercise each authorization boundary in order.
    const response = await exports.default.fetch("http://localhost/api/rooms/test/pull-requests", {
      method: "POST",
      headers: { Origin: "http://localhost", Cookie: cookie },
    });

    expect(response.status).toBe(status);
  }
});
