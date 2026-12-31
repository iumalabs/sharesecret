import type { MiddlewareHandler } from "hono";

/**
 * No inline scripts/styles, no framing, no third-party origins -- the app
 * ships all of its own JS/CSS and doesn't need anything else.
 *
 * Only covers responses the Worker produces. Cloudflare serves the HTML and
 * the static files without running it, those get the same list from
 * public/_headers. Change both together.
 */
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** Ciphertext and message status must never be written to a browser or proxy cache. */
export const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
};

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("Content-Security-Policy", CSP);
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()");
  c.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
};
