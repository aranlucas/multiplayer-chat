import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { handoffParticipantSchema } from "../src/shared/handoff";

test("independent same-name visitors retain separate identities and shared planning after reload", async ({
  app,
  browser,
  screen,
}) => {
  // Rooms are created by the server; an unknown link never creates one.
  await app.open("/?name=Alice");
  await screen.getByRole("button", "Start a thread").first().tap();
  await expect(screen.getByRole("button", "Edit implementation brief")).toBeVisible();
  const room = await browser.evaluate(() => window.location.pathname.split("/")[2] ?? "");

  await expect(browser.locator(".participant-row")).toHaveCount(1);

  const first = await browser.evaluate((id) => localStorage.getItem(`relay:${id}:identity`), room);

  await screen.getByRole("button", "Edit implementation brief").tap();
  await screen.getByLabel("Objective").fill("Preserve shared planning across reconnects");
  await screen.getByRole("button", "Save brief").tap();
  await expect(
    screen.getByText("Preserve shared planning across reconnects", { exact: true }),
  ).toBeVisible();
  // Simulate an independent visitor's empty storage, retaining the server's room.
  await browser.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await browser.reload();
  await expect(
    screen.getByText("Preserve shared planning across reconnects", { exact: true }),
  ).toBeVisible();

  const second = await browser.evaluate((id) => localStorage.getItem(`relay:${id}:identity`), room);

  expect(handoffParticipantSchema.parse(JSON.parse(second ?? "null")).id).not.toBe(
    handoffParticipantSchema.parse(JSON.parse(first ?? "null")).id,
  );
  await expect(browser.locator(".participant-row")).toHaveCount(2);
  await screen.getByLabel("Ask or steer the agent").fill("Unsent private draft");
  await browser.reload();
  await expect(screen.getByLabel("Ask or steer the agent")).toHaveValue("Unsent private draft");

  const reloaded = await browser.evaluate(
    (id) => localStorage.getItem(`relay:${id}:identity`),
    room,
  );

  expect(reloaded).toBe(second);
  await expect(browser.locator(".participant-row")).toHaveCount(2);
});

test("demo shows the merged PR and its published revision across reloads", async ({
  app,
  browser,
  screen,
}) => {
  await app.open("/r/reconnect-loop");
  await expect(screen.getByText("Merged · r7", { exact: true })).toBeVisible();
  await browser.reload();
  await expect(screen.getByText("Merged · r7", { exact: true })).toBeVisible();
});
