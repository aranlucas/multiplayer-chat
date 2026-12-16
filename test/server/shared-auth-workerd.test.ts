import { exports, env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { sessionCookie } from "./fixtures/sign-in";
import { createMockSharedAuth, MOCK_ISSUER, validWebRedirect } from "./fixtures/mock-shared-auth";
import { beginSignIn } from "@/server/shared-auth";

it.each([
  { userInfoSub: "another" },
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
        new Request("https://relay.example/api/auth/start"),
        {
          AUTH_DB: env.AUTH_DB,
          AUTH_CLIENT_ID: "relay-test-client",
          AUTH_CLIENT_SECRET: "synthetic",
          BETTER_AUTH_URL: "https://relay.example",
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
    const response = await exports.default.fetch(
      "https://relay.example/api/rooms/test/pull-requests",
      {
        method: "POST",
        headers: { Origin: "https://relay.example", Cookie: cookie },
      },
    );

    expect(response.status).toBe(status);
  }
});

it("accepts an identity without email and uses a subject-specific placeholder", async () => {
  expect(await sessionCookie("noemail", { noEmail: true })).toContain("session_token=");
  expect(
    await env.AUTH_DB.prepare("SELECT email FROM user WHERE name=?").bind("noemail").first("email"),
  ).toBe("noemail@users.sidequest.invalid");
});

it("registers HTTPS web redirects away from loopback", () => {
  expect(
    validWebRedirect(
      "https://relay-multiplayer-agent.aranlucas.workers.dev/api/auth/callback/sidequest",
    ),
  ).toBe(true);
  expect(validWebRedirect("https://relay.example/api/auth/callback/sidequest")).toBe(true);
  expect(
    validWebRedirect("https://relay-multiplayer-agent.localhost/api/auth/callback/sidequest"),
  ).toBe(false);
  expect(validWebRedirect("http://localhost:5173/api/auth/callback/sidequest")).toBe(false);
});
