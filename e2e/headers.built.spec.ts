import { type APIResponse } from "@playwright/test";
import { expect, test } from "./fixtures";

// Runs against the production build (see playwright.config.ts). Cloudflare
// answers navigations and static files without running the Worker, so the
// Worker's own tests can't tell whether the page that runs the client is
// protected -- for a while it wasn't.

const SECURITY_HEADERS = [
  "content-security-policy",
  "permissions-policy",
  "referrer-policy",
  "strict-transport-security",
  "x-content-type-options",
  "x-frame-options",
];

const pick = (headers: Record<string, string>) => Object.fromEntries(SECURITY_HEADERS.map((h) => [h, headers[h]]));

test.describe("documents", () => {
  for (const path of ["/", "/vault", "/s/syntheticid1"]) {
    test(`${path} carries the same security headers as the Worker`, async ({ page }) => {
      const response = await page.goto(path);
      const headers = response!.headers();
      expect(headers["content-type"]).toContain("text/html");

      expect(headers["content-security-policy"]).toContain("script-src 'self';");
      expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      // The HTML names the current assets, so it has to be revalidated.
      expect(headers["cache-control"]).toContain("must-revalidate");

      // public/_headers and the middleware are two copies of one policy.
      const api = await page.request.get("/api/v1/ping");
      expect(pick(headers)).toEqual(pick(api.headers()));
    });
  }
});

test.describe("caching", () => {
  test("fingerprinted assets are cacheable, a missing one is not", async ({ page }) => {
    const assets: APIResponse[] = [];
    await page.goto("/");
    const urls = await page.locator('script[src^="/assets/"], link[href^="/assets/"]').evaluateAll((els) =>
      els.map((el) => el.getAttribute("src") ?? el.getAttribute("href")!)
    );
    for (const url of urls) assets.push(await page.request.get(url));
    expect(assets.length).toBeGreaterThanOrEqual(2);
    for (const asset of assets) {
      expect(asset.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(asset.headers()["x-content-type-options"]).toBe("nosniff");
    }

    const missing = await page.request.get("/assets/index-gone.js");
    expect(missing.status()).toBe(404);
    expect(missing.headers()["cache-control"]).toBe("no-store");
  });

  test("API responses are never stored", async ({ page }) => {
    const created = await page.request.post("/api/v1/message", {
      data: { data: "aGVsbG8", pin: "12345", expireSeconds: 60 },
    });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const responses = [
      created,
      await page.request.get(`/api/v1/message/${id}`),
      await page.request.post(`/api/v1/message/${id}/reveal`, { data: { pin: "12345" } }),
      await page.request.get(`/api/v1/message/${id}`),
      await page.request.post("/api/v1/message", { data: {} }),
    ];
    expect(responses.map((r) => r.status())).toEqual([201, 200, 200, 404, 400]);
    for (const response of responses) expect(response.headers()["cache-control"]).toBe("no-store");
  });
});

test("the whole flow works under the real CSP", async ({ page, createSecret }) => {
  const problems: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(msg.text());
  });
  page.on("pageerror", (err) => problems.push(err.message));

  const { link, pin, message } = await createSecret();
  const qr = page.getByRole("img", { name: /QR code/ });
  await expect(qr).toBeVisible();
  expect(await qr.evaluate((img: HTMLImageElement) => img.decode().then(() => img.naturalWidth))).toBeGreaterThan(0);

  await page.goto(link);
  await page.getByLabel("PIN").fill(pin);
  await page.getByRole("button", { name: "Reveal secret" }).click();
  await expect(page.locator("pre.secret-body")).toHaveText(message);
  // Set through an inline style, the kind of thing a strict style-src can break.
  await expect(page.locator(".countdown-bar-fill")).toHaveAttribute("style", /width: \d+%/);

  expect(problems).toEqual([]);
});
