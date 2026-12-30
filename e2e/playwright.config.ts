import { defineConfig, devices } from "@playwright/test";

const PORT = 5183;
// The production build, for what the dev server can't show: it doesn't apply
// public/_headers and needs inline scripts that the real CSP forbids.
const BUILT_PORT = 5184;

export default defineConfig({
  testDir: ".",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // Capped rather than left at Playwright's default (half the machine's
  // cores): each worker drives a full Chromium instance rendering a
  // backdrop-filter-heavy UI, and this repo is routinely run alongside other
  // dev tooling (cf dev, other projects' workers, editors). High
  // worker counts were observed to starve individual pages under real-world
  // contention, producing spurious client-side timeouts unrelated to the
  // app itself.
  workers: process.env.CI ? 2 : 4,
  timeout: 45_000,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    permissions: ["clipboard-read", "clipboard-write"],
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: /.*\.(mobile|built)\.spec\.ts/,
    },
    {
      name: "built",
      use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${BUILT_PORT}` },
      testMatch: /.*\.built\.spec\.ts/,
    },
    {
      name: "mobile",
      use: { ...devices["Pixel 7"] },
      testMatch: /.*\.mobile\.spec\.ts/,
    },
  ],
  webServer: [
    { command: `deno task dev --port ${PORT} --strictPort`, port: PORT },
    { command: `deno task build && deno task preview --port ${BUILT_PORT} --strictPort`, port: BUILT_PORT },
  ].map(({ command, port }) => ({
    command,
    // deno.json lives at the repo root, one level up from this config.
    cwd: "..",
    url: `http://localhost:${port}/api/v1/ping`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
  })),
});
