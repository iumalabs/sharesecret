import { type Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Mode = "denied" | "missing";

/** Breaks the clipboard before any app code runs. Returns whatever leaks into errors or the console. */
async function breakClipboard(page: Page, mode: Mode): Promise<string[]> {
  const output: string[] = [];
  page.on("console", (msg) => output.push(msg.text()));
  page.on("pageerror", (err) => output.push(`uncaught: ${err.message}`));

  await page.addInitScript((mode) => {
    const original = navigator.clipboard;
    const denied = { writeText: () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError")) };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: mode === "missing" ? undefined : denied,
    });
    Object.assign(window, {
      repairClipboard: () => Object.defineProperty(navigator, "clipboard", { configurable: true, value: original }),
    });
  }, mode);
  return output;
}

const repairClipboard = (page: Page) =>
  page.evaluate(() => (window as unknown as { repairClipboard: () => void }).repairClipboard());

const HINT = /Select the text on this page and copy it yourself/;

test.describe("copying when the clipboard is unavailable (GH #87)", () => {
  for (const mode of ["denied", "missing"] as const) {
    test(`${mode}: link and PIN buttons explain how to copy by hand, and a retry works`, async ({ page, createSecret }) => {
      const output = await breakClipboard(page, mode);
      const { link, pin } = await createSecret();

      for (const [name, value] of [["Copy link", link], ["Copy PIN", pin]]) {
        const panel = page.locator(".result-panel", { has: page.getByRole("button", { name }) });
        await panel.getByRole("button", { name }).click();
        await expect(panel.getByRole("alert")).toHaveText(HINT);
        await expect(panel.getByRole("alert")).not.toContainText(value);
        // The button never claims success, and the value is there to select.
        await expect(panel.getByRole("button", { name })).toBeVisible();
        await expect(panel.locator(".result-value")).toHaveText(value);
      }
      expect(output.filter((line) => line.startsWith("uncaught") || line.includes(link) || line.includes(pin))).toEqual(
        [],
      );

      await repairClipboard(page);
      const panel = page.locator(".result-panel", { has: page.getByText("One-time link") });
      await panel.getByRole("button", { name: "Copy link" }).click();
      await expect(panel.getByRole("button", { name: "✓ Copied" })).toBeVisible();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
    });
  }

  test("revealed content: the hint doesn't extend the time the secret stays on screen", async ({ page, createSecret }) => {
    await page.clock.install();
    const output = await breakClipboard(page, "denied");
    const { link, pin, message } = await createSecret();
    await page.goto(link);
    await page.getByLabel("PIN").fill(pin);
    await page.getByRole("button", { name: "Reveal secret" }).click();
    await expect(page.getByRole("heading", { name: "Secret revealed" })).toBeVisible();

    await page.clock.fastForward(50_000);
    await page.getByRole("button", { name: "Copy content" }).click();
    await expect(page.getByRole("alert")).toHaveText(HINT);
    await expect(page.locator("pre.secret-body")).toHaveText(message);

    await page.clock.fastForward(11_000);
    await expect(page.getByRole("heading", { name: "Secret cleared" })).toBeVisible();
    await expect(page.getByText(message)).toHaveCount(0);
    expect(output.filter((line) => line.startsWith("uncaught") || line.includes(message))).toEqual([]);
  });

  test("a second copy restarts the '✓ Copied' label instead of cutting it short", async ({ page, createSecret }) => {
    await page.clock.install();
    await createSecret();
    const panel = page.locator(".result-panel", { has: page.getByText("One-time link") });
    const button = panel.getByRole("button");

    await button.click();
    await expect(button).toHaveText("✓ Copied");
    await page.clock.fastForward(1_000);
    await button.click();
    await page.clock.fastForward(1_000);
    await expect(button).toHaveText("✓ Copied");
    await page.clock.fastForward(700);
    await expect(button).toHaveText("Copy link");
  });
});
