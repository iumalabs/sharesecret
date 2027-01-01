import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/worker/index";

const INDEX = "<!doctype html><div id=root></div>";

/** Runs the real app with a stand-in for the static files, which this test pool doesn't build. */
function request(path: string, init?: RequestInit) {
  const ASSETS = {
    fetch: () => Promise.resolve(new Response(INDEX, { headers: { "Content-Type": "text/html; charset=utf-8" } })),
  };
  // deno-lint-ignore no-explicit-any
  return worker.fetch(new Request(`https://example.com${path}`, init), { ...env, ASSETS } as any);
}

describe("Worker routing", () => {
  it.each(["/", "/vault", "/s/abc123", "/no/such/page"])("falls back to the app shell for %s", async (path) => {
    const res = await request(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX);
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  });

  it("answers API routes itself", async () => {
    const res = await request("/api/v1/ping");
    expect(await res.text()).toBe("pong");
  });

  it("returns a plain 404 for a missing asset instead of the app shell", async () => {
    const res = await request("/assets/index-gone.js");
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("only falls back for GET", async () => {
    const res = await request("/vault", { method: "POST" });
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });
});
