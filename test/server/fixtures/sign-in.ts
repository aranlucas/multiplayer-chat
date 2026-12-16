import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { provider } from "./room-worker";
import type { IdTokenOverrides } from "./mock-shared-auth";

export async function sessionCookie(sub: string, overrides: IdTokenOverrides = {}) {
  const start = await exports.default.fetch("https://relay.example/api/auth/start?return=/r/test", {
    redirect: "manual",
  });

  expect(start.status).toBe(302);
  const url = start.headers.get("location") ?? "";
  expect(provider.inspect(url)).toMatchObject({
    redirectURI: "https://relay.example/api/auth/callback/sidequest",
    scope: ["openid", "profile", "email"],
    codeChallengeMethod: "S256",
  });

  const callback = provider.authorize(
    url,
    { sub, name: sub, email: sub + "@example.test" },
    overrides,
  );

  const result = await exports.default.fetch(callback, {
    headers: { Cookie: cookies(start) },
    redirect: "manual",
  });

  const session = result.headers.getSetCookie().find((cookie) => cookie.includes("session_token="));

  if (session && !/SameSite=None/i.test(session)) {
    throw new Error("Session unavailable to verified previews");
  }

  return cookies(result);
}

function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}
