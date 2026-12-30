import { type Page, type Route } from "@playwright/test";
import { PIN_SIZE } from "../src/shared/constants";
import { expect, parseLink, test } from "./fixtures";

const CHECK = /\/api\/v1\/message\/[^/]+$/;
const REVEAL = "**/api/v1/message/*/reveal";

const json = (status: number, body: unknown) => (route: Route) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const pinScreen = (page: Page) => page.getByRole("heading", { name: "Someone left you a sealed note" });

async function submitPin(page: Page, pin: string) {
  await page.getByLabel("PIN").fill(pin);
  await page.getByRole("button", { name: "Reveal secret" }).click();
}

/** Counts reveal POSTs, the only request that can spend an attempt or the secret itself. */
function countReveals(page: Page): () => number {
  let count = 0;
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/reveal")) count++;
  });
  return () => count;
}

test.describe("temporary failures of the initial check (GH #82)", () => {
  const failures: [string, string, (route: Route) => Promise<void>][] = [
    ["503", "Couldn't check this link", json(503, {})],
    ["429", "Too many requests", json(429, { error: "Too many requests" })],
    ["aborted request", "Couldn't check this link", (route) => route.abort("failed")],
  ];

  for (const [name, heading, handler] of failures) {
    test(`${name}: offers a retry that still has the key`, async ({ page, createSecret }) => {
      const { link, id, pin, message } = await createSecret();
      await page.route(CHECK, handler);
      await page.goto(link);

      await expect(page.getByRole("heading", { name: heading })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/s/${id}$`)); // the key is only in memory now

      const retry = page.getByRole("button", { name: "Try again" });
      await retry.click();
      await expect(retry).toBeEnabled();
      await expect(page.getByRole("heading", { name: heading })).toBeVisible();

      await page.unroute(CHECK);
      await retry.click();
      await submitPin(page, pin);
      await expect(page.locator("pre.secret-body")).toHaveText(message);
    });
  }

  test("a 404 is still final", async ({ page, createSecret }) => {
    const { link } = await createSecret();
    await page.route(CHECK, json(404, { error: "Not found" }));
    await page.goto(link);
    await expect(page.getByRole("heading", { name: "Secret not found" })).toBeVisible();
  });
});

test.describe("temporary failures of the reveal itself (GH #82)", () => {
  const failures: [string, RegExp, (route: Route) => Promise<void>][] = [
    ["429", /Wait a minute.*didn't use up a PIN attempt/, json(429, { error: "Too many requests" })],
    ["503", /temporarily unavailable/, json(503, {})],
    // E.g. a firewall page in front of the Worker: no attemptsRemaining.
    ["403 that didn't come from the API", /temporarily unavailable/, json(403, {})],
  ];

  for (const [name, text, handler] of failures) {
    test(`${name}: keeps the PIN screen and the typed PIN`, async ({ page, createSecret }) => {
      const { link, pin, message } = await createSecret();
      const reveals = countReveals(page);
      await page.route(REVEAL, handler);
      await page.goto(link);
      await submitPin(page, pin);

      await expect(page.getByRole("alert")).toHaveText(text);
      await expect(page.getByLabel("PIN")).toHaveValue(pin);
      expect(reveals()).toBe(1);

      await page.unroute(REVEAL);
      await page.getByRole("button", { name: "Reveal secret" }).click();
      await expect(page.locator("pre.secret-body")).toHaveText(message);
    });
  }

  test("a lost reply is reported as unknown and never replayed", async ({ page, createSecret }) => {
    const { link, pin } = await createSecret();
    const reveals = countReveals(page);
    // The server handles the request, but the browser never sees the answer.
    await page.route(REVEAL, async (route) => {
      await route.fetch();
      await route.abort("connectionreset");
    });
    await page.goto(link);
    await submitPin(page, pin);

    await expect(page.getByRole("heading", { name: "The answer got lost" })).toBeVisible();
    await page.getByRole("button", { name: "Check the link" }).click();
    await expect(page.getByRole("heading", { name: "Secret not found" })).toBeVisible();
    expect(reveals()).toBe(1);
  });

  test("a request that never arrived leaves the secret readable", async ({ page, createSecret }) => {
    const { link, pin, message } = await createSecret();
    await page.route(REVEAL, (route) => route.abort("failed"));
    await page.goto(link);
    await submitPin(page, pin);
    await expect(page.getByRole("heading", { name: "The answer got lost" })).toBeVisible();

    await page.unroute(REVEAL);
    await page.getByRole("button", { name: "Check the link" }).click();
    await expect(pinScreen(page)).toBeVisible();
    await submitPin(page, pin);
    await expect(page.locator("pre.secret-body")).toHaveText(message);
  });

  test("a success with an unreadable body counts as a lost reply", async ({ page, createSecret }) => {
    const { link, pin } = await createSecret();
    await page.route(REVEAL, (route) => route.fulfill({ status: 200, body: '{"data":"AA' }));
    await page.goto(link);
    await submitPin(page, pin);
    await expect(page.getByRole("heading", { name: "The answer got lost" })).toBeVisible();
  });
});

test.describe("PIN length (GH #84)", () => {
  test("an incomplete or overlong PIN can't be submitted by any route", async ({ page, createSecret }) => {
    const { link } = await createSecret();
    const reveals = countReveals(page);
    await page.goto(link);
    const input = page.getByLabel("PIN");
    const submit = page.getByRole("button", { name: "Reveal secret" });
    await expect(page.getByText(`The PIN has exactly ${PIN_SIZE} digits.`)).toBeVisible();

    for (const bad of ["1", "1".repeat(PIN_SIZE - 1), "1".repeat(PIN_SIZE + 1)]) {
      await page.evaluate((text) => navigator.clipboard.writeText(text), bad);
      await input.fill("");
      await input.press("ControlOrMeta+v");
      await expect(input).toHaveValue(bad);
      await expect(submit).toBeDisabled();
      await input.press("Enter");
      // Past the disabled button and the native validation, straight to the handler.
      await page.locator("form.card").evaluate((form) =>
        form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))
      );
    }
    await expect(page.getByText(`That's ${PIN_SIZE + 1} digits.`)).toBeVisible();
    expect(reveals()).toBe(0);
  });

  test("a leading zero is part of the PIN", async ({ page, createSecret }) => {
    const { link } = await createSecret();
    const pin = "0".repeat(PIN_SIZE - 1) + "7";
    await page.route(REVEAL, json(403, { error: "Incorrect PIN", attemptsRemaining: 1 }));
    await page.goto(link);

    const request = page.waitForRequest(REVEAL);
    await submitPin(page, pin);
    expect((await request).postDataJSON()).toEqual({ pin });
    await expect(page.getByRole("alert")).toHaveText("Incorrect PIN (1 attempt left)");
  });
});

// Deliberately page.goto() without gotoFresh: changing only the fragment is a
// same-document navigation, which is the case under test.
test.describe("correcting an incomplete link in the same tab (GH #85)", () => {
  test("the complete link recovers, is scrubbed, and doesn't submit anything", async ({ page, createSecret }) => {
    const { link, id, pin, message } = await createSecret();
    const reveals = countReveals(page);
    await page.goto(`/s/${id}`);
    await expect(page.getByRole("heading", { name: "Incomplete link" })).toBeVisible();

    await page.goto(link);
    await expect(pinScreen(page)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/s/${id}$`));
    await expect(page.getByLabel("PIN")).toHaveValue("");
    expect(reveals()).toBe(0);

    await submitPin(page, pin);
    await expect(page.locator("pre.secret-body")).toHaveText(message);
  });

  test("malformed replacements stay on 'Incomplete link' and can still be corrected", async ({ page, createSecret }) => {
    const { link, id } = await createSecret();
    await page.goto(`/s/${id}`);
    // Too short for a key, then characters base64 doesn't have at all.
    for (const bad of ["not-a-real-key", "***"]) {
      const checked = page.waitForResponse(CHECK);
      await page.goto(`/s/${id}#${bad}`);
      await checked;
      await expect(page.getByRole("heading", { name: "Incomplete link" })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/s/${id}$`));
    }

    await page.goto(link);
    await expect(pinScreen(page)).toBeVisible();
  });

  test("a slow result for the previous link can't overwrite the new one", async ({ page, createSecret }) => {
    const { link, id, key } = await createSecret();
    // Delays the first import (wrong key) and lets it fail late; the first
    // status check is held back and answers 404 late.
    await page.addInitScript(() => {
      const orig = crypto.subtle.importKey.bind(crypto.subtle);
      let calls = 0;
      crypto.subtle.importKey = (async (...args: Parameters<typeof orig>) => {
        if (calls++ < 2) await new Promise((resolve) => setTimeout(resolve, 1_500));
        return await orig(...args);
      }) as typeof orig;
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => release = resolve);
    let checks = 0;
    await page.route(CHECK, async (route) => {
      if (checks++ > 0) return route.continue();
      await held;
      await json(404, { error: "Not found" })(route);
    });

    await page.goto(`/s/${id}`);
    // Wait until the app has picked up each link before opening the next, or
    // the browser may deliver them as a single change.
    for (const stale of ["not-a-real-key", "A".repeat(key.length)]) {
      const checked = page.waitForRequest(CHECK);
      await page.goto(`/s/${id}#${stale}`);
      await checked;
    }
    await page.goto(link);
    await expect(pinScreen(page)).toBeVisible();

    const late = page.waitForResponse((res) => CHECK.test(res.url()) && res.status() === 404);
    release();
    await late;
    await page.waitForTimeout(2_000);
    await expect(pinScreen(page)).toBeVisible();
  });

  test("a link opened over a revealed secret is scrubbed but doesn't discard it", async ({ page, createSecret }) => {
    const { link, id, pin, message } = await createSecret();
    expect(parseLink(link).id).toBe(id);
    await page.goto(link);
    await submitPin(page, pin);
    await expect(page.locator("pre.secret-body")).toHaveText(message);

    await page.goto(link);
    await expect(page).toHaveURL(new RegExp(`/s/${id}$`));
    await expect(page.locator("pre.secret-body")).toHaveText(message);
  });
});
