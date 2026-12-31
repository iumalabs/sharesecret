import { type Page, type Route } from "@playwright/test";
import { expect, test } from "./fixtures";

const STORAGE_KEY = "sharesecret:vault";
const MESSAGE = /\/api\/v1\/message\/[^/]+$/;

interface Entry {
  id: string;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
}

const entry = (id: string, overrides: Partial<Entry> = {}): Entry => ({
  id,
  createdAt: Date.now() - 60_000,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  revoked: false,
  ...overrides,
});

async function seed(page: Page, entries: unknown): Promise<void> {
  await page.goto("/favicon.svg"); // same origin, without running the app
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [STORAGE_KEY, JSON.stringify(entries)]);
}

const stored = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "[]"), STORAGE_KEY);
const row = (page: Page, id: string) => page.locator(".vault-item", { hasText: id });
const count = (page: Page, label: string) => page.locator(".vault-counts span", { hasText: label }).locator("strong");
const vaultLink = (page: Page, count: number) =>
  page.getByRole("navigation").getByRole("link", { name: count > 0 ? `Vault ${count}` : "Vault", exact: true });

const fulfill = (route: Route, status: number, body: unknown = {}) =>
  route.fulfill({ status, contentType: "application/json", body: status === 204 ? "" : JSON.stringify(body) });

/** Answers status checks and revocations; the handlers can be swapped mid-test. */
async function mockApi(page: Page) {
  const calls: string[] = [];
  const api = {
    calls,
    get: (route: Route, _id: string): Promise<void> => fulfill(route, 200, { expiresAt: 0 }),
    delete: (route: Route, _id: string): Promise<void> => fulfill(route, 204),
  };
  await page.route(MESSAGE, (route) => {
    const id = route.request().url().split("/").pop()!;
    const method = route.request().method();
    calls.push(`${method} ${id}`);
    return method === "DELETE" ? api.delete(route, id) : api.get(route, id);
  });
  return api;
}

test.describe("status checks that fail (GH #83)", () => {
  for (
    const [name, fail] of [
      ["503", (route: Route) => fulfill(route, 503)],
      ["429", (route: Route) => fulfill(route, 429)],
      ["aborted request", (route: Route) => route.abort("failed")],
    ] as const
  ) {
    test(`${name}: the status is unknown and can be checked again`, async ({ page }) => {
      const api = await mockApi(page);
      api.get = fail;
      await seed(page, [entry("flaky1")]);
      await page.goto("/vault");

      await expect(row(page, "flaky1").getByText("Status unknown")).toBeVisible();
      await expect(count(page, "Unknown")).toHaveText("1");
      await expect(count(page, "Unavailable")).toHaveText("0");
      expect(await stored(page)).toMatchObject([{ id: "flaky1", revoked: false }]);
      await expect(vaultLink(page, 1)).toBeVisible();

      api.get = (route) => fulfill(route, 200, { expiresAt: 0 });
      await row(page, "flaky1").getByRole("button", { name: "Check again" }).click();
      await expect(row(page, "flaky1").getByText("Live", { exact: true })).toBeVisible();
      await expect(count(page, "Live")).toHaveText("1");
      await expect(page.locator(".vault-counts")).not.toContainText("Unknown");
    });
  }

  test("a 404 for one entry doesn't touch the others", async ({ page }) => {
    const api = await mockApi(page);
    api.get = (route, id) => id === "missing1" ? fulfill(route, 404) : fulfill(route, 200, { expiresAt: 0 });
    await seed(page, [entry("missing1"), entry("present1")]);
    await page.goto("/vault");

    await expect(row(page, "missing1").getByText("No longer available")).toBeVisible();
    await expect(row(page, "present1").getByText("Live", { exact: true })).toBeVisible();
    await expect(vaultLink(page, 1)).toBeVisible();
    const [missing, present] = await stored(page);
    expect(missing).toMatchObject({ id: "missing1", gone: true });
    expect(present).not.toHaveProperty("gone");
  });

  test("a 404 is reported neutrally, remembered, and leaves the badge", async ({ page }) => {
    const api = await mockApi(page);
    api.get = (route) => fulfill(route, 404, { error: "Not found" });
    await seed(page, [entry("missing1")]);
    await page.goto("/vault");

    await expect(row(page, "missing1").getByText("No longer available")).toBeVisible();
    await expect(count(page, "Unavailable")).toHaveText("1");
    await expect(vaultLink(page, 0)).toBeVisible();

    await page.goto("/how");
    await expect(vaultLink(page, 0)).toBeVisible();
    await page.goto("/vault");
    await expect(row(page, "missing1").getByText("No longer available")).toBeVisible();
    expect(api.calls).toEqual(["GET missing1"]);
  });
});

test.describe("revocations that fail (GH #83)", () => {
  for (
    const [name, fail, message] of [
      ["503", (route: Route) => fulfill(route, 503), /Not revoked: the service/],
      ["429", (route: Route) => fulfill(route, 429), /Not revoked: too many requests/],
      ["aborted request", (route: Route) => route.abort("failed"), /may still be live/],
    ] as const
  ) {
    test(`${name}: shows an error, changes nothing, and can be retried`, async ({ page }) => {
      const api = await mockApi(page);
      api.delete = fail;
      await seed(page, [entry("revokeme1")]);
      await page.goto("/vault");
      const target = row(page, "revokeme1");

      await target.getByRole("button", { name: "Revoke" }).click();
      await expect(target.getByRole("alert")).toHaveText(message);
      await expect(target.getByRole("button", { name: "Revoke" })).toBeEnabled();
      await expect(target.getByText("Live", { exact: true })).toBeVisible();
      await expect(count(page, "Revoked")).toHaveText("0");
      expect(await stored(page)).toMatchObject([{ id: "revokeme1", revoked: false }]);

      api.delete = (route) => fulfill(route, 204);
      await target.getByRole("button", { name: "Revoke" }).click();
      await expect(target.getByText("Revoked by you")).toBeVisible();
      await expect(target.getByRole("alert")).toHaveCount(0);
      await expect(count(page, "Revoked")).toHaveText("1");
      expect(await stored(page)).toMatchObject([{ id: "revokeme1", revoked: true }]);
    });
  }

  test("revoking something that is already gone doesn't claim a revocation", async ({ page }) => {
    const api = await mockApi(page);
    api.delete = (route) => fulfill(route, 404, { error: "Not found" });
    await seed(page, [entry("toolate1")]);
    await page.goto("/vault");
    await row(page, "toolate1").getByRole("button", { name: "Revoke" }).click();

    await expect(row(page, "toolate1").getByText("No longer available")).toBeVisible();
    expect(await stored(page)).toMatchObject([{ id: "toolate1", revoked: false, gone: true }]);
  });

  test("a secret whose status is unknown can be revoked, and a failure is still reported", async ({ page }) => {
    const api = await mockApi(page);
    api.get = (route) => fulfill(route, 503);
    api.delete = (route) => fulfill(route, 503);
    await seed(page, [entry("unsure1")]);
    await page.goto("/vault");
    const target = row(page, "unsure1");
    await expect(target.getByText("Status unknown")).toBeVisible();

    await target.getByRole("button", { name: "Revoke" }).click();
    await expect(target.getByRole("alert")).toHaveText(/Not revoked/);
    await expect(target.getByText("Status unknown")).toBeVisible();

    api.delete = (route) => fulfill(route, 204);
    await target.getByRole("button", { name: "Revoke" }).click();
    await expect(target.getByText("Revoked by you")).toBeVisible();
  });

  test("two pending rows don't affect each other", async ({ page }) => {
    const api = await mockApi(page);
    const pending = new Map<string, (status: number) => void>();
    api.delete = async (route, id) => {
      const status = await new Promise<number>((resolve) => pending.set(id, resolve));
      await fulfill(route, status);
    };
    await seed(page, [entry("rowone1"), entry("rowtwo2")]);
    await page.goto("/vault");
    const [one, two] = [row(page, "rowone1"), row(page, "rowtwo2")];
    await one.getByRole("button", { name: "Revoke" }).click();
    await two.getByRole("button", { name: "Revoke" }).click();
    await expect(one.getByRole("button", { name: "Revoking…" })).toBeDisabled();
    await expect(two.getByRole("button", { name: "Revoking…" })).toBeDisabled();
    await expect.poll(() => pending.size).toBe(2);

    pending.get("rowone1")!(503);
    await expect(one.getByRole("alert")).toBeVisible();
    await expect(one.getByRole("button", { name: "Revoke" })).toBeEnabled();
    await expect(two.getByRole("button", { name: "Revoking…" })).toBeDisabled();

    pending.get("rowtwo2")!(204);
    await expect(two.getByText("Revoked by you")).toBeVisible();
    await expect(one.getByText("Live", { exact: true })).toBeVisible();
    await expect(vaultLink(page, 1)).toBeVisible();
  });
});

test.describe("badge without a reload (GH #88)", () => {
  test("follows creation, revocation and other tabs", async ({ page, context, createSecret }) => {
    const { id } = await createSecret();
    await expect(vaultLink(page, 1)).toBeVisible();

    const other = await context.newPage();
    await other.goto("/vault");
    await row(other, id).getByRole("button", { name: "Revoke" }).click();
    await expect(row(other, id).getByText("Revoked by you")).toBeVisible();
    await expect(vaultLink(other, 0)).toBeVisible();
    await expect(vaultLink(page, 0)).toBeVisible();

    // The other direction, with the Vault page open: the list follows as well.
    await page.getByRole("button", { name: "Send another secret" }).click();
    await page.getByRole("textbox", { name: "Secret message" }).fill("second");
    await page.getByRole("button", { name: "Encrypt & get link" }).click();
    await expect(vaultLink(other, 1)).toBeVisible();
    await expect(other.locator(".vault-item")).toHaveCount(2);

    // Unrelated keys are ignored, clearing everything is not.
    await other.evaluate(() => localStorage.setItem("unrelated", "1"));
    await expect(vaultLink(page, 1)).toBeVisible();
    await other.evaluate(() => localStorage.clear());
    await expect(vaultLink(page, 0)).toBeVisible();
  });

  test("follows expiry, together with the row on the Vault page", async ({ page }) => {
    await mockApi(page);
    await page.clock.install();
    await seed(page, [
      entry("soon1", { expiresAt: Math.floor(Date.now() / 1000) + 120 }),
      entry("later1", { expiresAt: Math.floor(Date.now() / 1000) + 7200 }),
    ]);
    await page.goto("/vault");
    await expect(row(page, "soon1").getByText("Live", { exact: true })).toBeVisible();
    await expect(vaultLink(page, 2)).toBeVisible();

    await page.clock.fastForward(130_000);
    await expect(vaultLink(page, 1)).toBeVisible();
    await expect(row(page, "soon1").getByText("Expired", { exact: true })).toBeVisible();
    await expect(row(page, "later1").getByText("Live", { exact: true })).toBeVisible();
  });

  test("everything keeps working with storage disabled, just without a history", async ({ page, createSecret }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new DOMException("Access is denied for this document.", "SecurityError");
        },
      });
    });
    await createSecret();
    await expect(vaultLink(page, 0)).toBeVisible();
    await page.goto("/vault");
    await expect(page.getByText("No secrets created in this browser yet.")).toBeVisible();
    expect(errors).toEqual([]);
  });
});

test.describe("damaged history (GH #94)", () => {
  const damaged = [
    null,
    { id: "incomplete1" },
    "text",
    { ...entry("ok"), id: "../ping" },
    { ...entry("ok"), id: 7 },
    { ...entry("badcreated1"), createdAt: "yesterday" },
    { ...entry("badexpiry1"), expiresAt: null },
    { ...entry("badrevoked1"), revoked: "no" },
    { ...entry("badgone1"), gone: 1 },
  ];

  test("every page renders, and only the valid row is listed and checked", async ({ page }) => {
    const api = await mockApi(page);
    await seed(page, [...damaged.slice(0, 4), entry("survivor1"), ...damaged.slice(4)]);

    await page.goto("/");
    await expect(page.getByRole("heading", { name: /Say it once\./ })).toBeVisible();
    await page.getByRole("link", { name: "How it works" }).click();
    await expect(page.getByRole("heading", { name: "The three-step protocol" })).toBeVisible();
    await vaultLink(page, 1).click();

    await expect(page.locator(".vault-item")).toHaveCount(1);
    await expect(row(page, "survivor1").getByText("Live", { exact: true })).toBeVisible();
    expect(api.calls).toEqual(["GET survivor1"]);

    await row(page, "survivor1").getByRole("button", { name: "Revoke" }).click();
    await expect(row(page, "survivor1").getByText("Revoked by you")).toBeVisible();
    expect(await stored(page)).toMatchObject([{ id: "survivor1", revoked: true }]);
  });
});

test.describe("local cleanup (GH #95)", () => {
  const history = () => [
    entry("alive1"),
    entry("expired1", { expiresAt: Math.floor(Date.now() / 1000) - 60 }),
    entry("revoked1", { revoked: true }),
  ];

  test("'Remove inactive' keeps what may still be live", async ({ page }) => {
    const api = await mockApi(page);
    await seed(page, history());
    await page.goto("/vault");
    await expect(page.getByText("It doesn't revoke anything")).toBeVisible();
    await expect(page.locator(".vault-item")).toHaveCount(3);

    const button = page.getByRole("button", { name: "Remove inactive" });
    await button.click();
    await expect(page.locator(".vault-item")).toHaveCount(1);
    await expect(row(page, "alive1").getByText("Live", { exact: true })).toBeVisible();
    await expect(button).toBeDisabled();
    await expect(vaultLink(page, 1)).toBeVisible();
    expect(api.calls).toEqual(["GET alive1"]);
  });

  test("'Clear history' asks first, revokes nothing, and leaves other storage alone", async ({ page }) => {
    const api = await mockApi(page);
    await seed(page, history());
    await page.evaluate(() => localStorage.setItem("unrelated", "keep me"));
    await page.goto("/vault");
    await expect(vaultLink(page, 1)).toBeVisible();
    const button = page.getByRole("button", { name: "Clear history" });

    const questions: string[] = [];
    page.once("dialog", (dialog) => {
      questions.push(dialog.message());
      return dialog.dismiss();
    });
    await button.click();
    await expect(page.locator(".vault-item")).toHaveCount(3);

    page.once("dialog", (dialog) => dialog.accept());
    await button.click();
    await expect(page.getByText("No secrets created in this browser yet.")).toBeVisible();
    await expect(vaultLink(page, 0)).toBeVisible();

    expect(questions[0]).toContain("1 of these secrets may still be live. They won't be revoked");
    expect(await stored(page)).toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem("unrelated"))).toBe("keep me");
    expect(api.calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
  });

  test("without live secrets the question has no warning", async ({ page }) => {
    await seed(page, history().slice(1));
    await page.goto("/vault");
    let question = "";
    page.once("dialog", (dialog) => {
      question = dialog.message();
      return dialog.accept();
    });
    await page.getByRole("button", { name: "Clear history" }).click();
    await expect(page.getByText("No secrets created in this browser yet.")).toBeVisible();
    expect(question).toBe("Clear the history in this browser?");
  });
});
