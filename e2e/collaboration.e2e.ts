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
  await expect(browser.locator(".collaboration-rail .brief-objective")).toHaveText(
    "Preserve shared planning across reconnects",
  );
  // Simulate an independent visitor's empty storage, retaining the server's room.
  await browser.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await browser.reload();
  await expect(browser.locator(".collaboration-rail .brief-objective")).toHaveText(
    "Preserve shared planning across reconnects",
  );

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

test("a late joiner catches up while someone works, leaves, and returns to what changed", async ({
  app,
  browser,
  screen,
}) => {
  const panel = browser.locator(".catch-up");
  const composer = screen.getByLabel("Ask or steer the agent");

  async function recordDecision(text: string) {
    await screen.getByRole("button", "Record", { exact: true }).tap();
    await browser.locator(".decision-form textarea").first().fill(text);
    await screen.getByRole("button", "Record decision").tap();
    await expect(browser.locator(".decision-card").filter({ hasText: text })).toBeVisible();
  }

  // Short enough that the summary scrolls.
  await browser.setViewport({ width: 1440, height: 520 });
  await app.open("/?name=Alice");
  await screen.getByRole("button", "Start a thread").first().tap();
  const [alice] = browser.tabs();
  await screen.getByRole("button", "Edit implementation brief").tap();
  await screen.getByLabel("Objective").fill("Keep drafts across reconnects");
  await screen.getByRole("button", "Save brief").tap();
  await recordDecision("Store drafts per participant");
  await recordDecision("Keep an intentional clear");
  // Alice was here for all of it.
  await expect(panel).toHaveCount(0);

  const link = new URL(await browser.url());
  link.search = "?name=Bob";
  const bob = await browser.newTab();
  await browser.goto(link.href);
  await expect(panel).toContainText("The room so far · up to event 3");
  await expect(panel).toContainText("Keep drafts across reconnects");
  await panel.getByRole("button", { name: /Store drafts per participant/ }).tap();
  await expect(browser.locator(".transcript-event.is-selected")).toContainText(
    "Alice recorded a decision: Store drafts per participant",
  );
  await composer.fill("Bob is still typing");

  const linePosition = () =>
    browser.evaluate(() => {
      const lines = [...document.querySelectorAll(".catch-up [data-reading-key^='decision:']")];

      return Math.round(lines[0]?.getBoundingClientRect().top ?? 0);
    });

  const scrolled = await browser.evaluate(() => {
    const scroller = document.querySelector(".catch-up-scroll");

    // Past the objective, so the first decision is the line at the top.
    if (scroller) {
      scroller.scrollTop = 120;
    }

    return scroller?.scrollTop ?? 0;
  });

  expect(scrolled).toBe(120);
  const reading = await linePosition();

  // Alice keeps working; Bob's summary holds still until he asks for the rest.
  await alice.activate();
  await recordDecision("Never expire drafts");
  await screen.getByRole("button", "Start review").tap();
  await expect(browser.locator(".review-status-in_review")).toBeVisible();
  await bob.activate();
  await expect(panel).toContainText("2 new since this summary");
  await expect(panel).toContainText("up to event 3");
  expect(await linePosition()).toBe(reading);
  await screen.getByRole("button", "Add to summary").tap();
  await expect(panel).toContainText("up to event 5");
  await expect(panel).toContainText("Never expire drafts");
  // This one is listed above the line he is reading.
  await expect(panel).toContainText("Plan review Requested by Alice");
  // Scrolling lands on whole pixels; the new line itself is about 50 tall.
  expect(Math.abs((await linePosition()) - reading)).toBeLessThanOrEqual(1);
  await expect(composer).toHaveValue("Bob is still typing");

  await screen.getByRole("button", "Dismiss catch-up").tap();
  await browser.reload();
  await expect(composer).toHaveValue("Bob is still typing");
  // The room has loaded, so the summary had its chance to open.
  await expect(browser.locator(".decision-card")).toHaveCount(3);
  await expect(panel).toHaveCount(0);

  // Bob disconnects. He returns to what happened without him, not to the whole room again.
  await bob.close();
  await alice.activate();
  await recordDecision("Warn when storage is full");
  await browser.newTab();
  await browser.goto(link.href);
  await expect(panel).toContainText("Since event 5");
  await expect(panel).toContainText("Warn when storage is full");
  await expect(panel).not.toContainText("Never expire drafts");
  await screen.getByRole("button", "Whole room").tap();
  await expect(panel).toContainText("Never expire drafts");

  await alice.activate();
  await browser.reload();
  await expect(browser.locator(".participant-row")).toHaveCount(2);
  await expect(panel).toHaveCount(0);
});

test("a decision links to the agent's tool call the maintainer selected, for everyone", async ({
  app,
  browser,
  screen,
}) => {
  const toolRow = browser.locator(".activity-row").filter({ hasText: "src/draft.ts" });
  const selected = browser.locator(".transcript-event.is-selected");
  const source = screen.getByRole("button", "View source");

  await app.open("/?name=Alice");
  await screen.getByRole("button", "Start a thread").first().tap();
  await screen.getByLabel("Ask or steer the agent").fill("Edit the draft");
  await browser.keyboard.press("Enter");
  await expect(browser.locator(".transcript-event").first()).toContainText("Edit the draft");
  await browser.reload();
  await expect(toolRow).toContainText("edit");
  await toolRow.tap();

  await screen.getByRole("button", "Record", { exact: true }).tap();
  await browser.locator(".decision-form textarea").first().fill("Keep drafts per person");
  await expect(screen.getByText("Linked to selected timeline event")).toBeVisible();
  await screen.getByRole("button", "Record decision").tap();
  await expect(browser.locator(".decision-card")).toContainText("Keep drafts per person");
  await expect(browser.locator(".decision-form")).toHaveCount(0);

  // Someone else follows the link on their own copy of the transcript.
  const link = new URL(await browser.url());
  link.search = "?name=Bob";
  await browser.newTab();
  await browser.goto(link.href);
  await source.tap();
  await expect(selected).toContainText("src/draft.ts");
  await expect(selected).toContainText("edit");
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

test("on a phone each participant's initial sits in the middle of the avatar", async ({
  app,
  browser,
  screen,
}) => {
  await browser.setViewport({ width: 390, height: 844 });
  await app.open("/?name=Alice");
  await screen.getByRole("button", "Start a thread").first().tap();
  await screen.getByRole("button", { name: /^People/ }).tap();
  await expect(browser.locator(".mobile-person .avatar")).toHaveText("A");

  const offCentre = await browser.evaluate(() => {
    const avatar = document.querySelector(".mobile-person .avatar");

    if (!avatar) {
      return null;
    }

    const initial = document.createRange();
    initial.selectNodeContents(avatar);
    const text = initial.getBoundingClientRect();
    const circle = avatar.getBoundingClientRect();

    return Math.max(
      Math.abs(text.x + text.width / 2 - (circle.x + circle.width / 2)),
      Math.abs(text.y + text.height / 2 - (circle.y + circle.height / 2)),
    );
  });

  expect(offCentre).toBeLessThanOrEqual(1);
});
