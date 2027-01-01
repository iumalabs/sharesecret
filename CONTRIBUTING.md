# Contributing

## Stack

- **Runtime:** Cloudflare Workers (via
  [`@cloudflare/vite-plugin`](https://developers.cloudflare.com/workers/vite-plugin/)) — a single Worker serves both the
  Hono API and the built React SPA.
- **API:** [Hono](https://hono.dev/), TypeScript.
- **UI:** React 19 + Vite.
- **Storage:** Cloudflare D1 (SQLite).
- **Build & tooling** — Deno 2 manages dependencies, the lockfile and tasks. Install Node.js 24 as well. The Vite and
  `cf` tasks run their locally installed CLIs under Node for native modules and TypeScript config loading. No global CLI
  installation is needed.
- **Type checking:** `deno check` instead of `tsc`, via a
  [Deno workspace](https://docs.deno.com/runtime/fundamentals/workspaces/) with two members -- `src/worker/deno.json`
  (no DOM lib; `types` points at `.cloudflare/types/index.d.ts` + `@cloudflare/vitest-plugin/types`) and
  `src/react-app/deno.json` (DOM + `jsx: react-jsx`). The split matters, not just for tidiness: it's what keeps
  browser-only globals (`window`, `document`, `localStorage`) out of Worker code at typecheck time, and Worker-only
  ambient types out of the React app. Verified with a negative-control check before relying on it (a deliberate
  `window.` reference in `src/worker/` correctly fails `deno check`, same as it did under the old `tsc`
  project-reference setup). `DENO_COMPAT=1` (extensionless relative imports, matching the app's existing bundler-style
  import convention) is required for `deno check` to resolve this codebase's imports -- it's baked into the `typecheck`
  task, not something you need to set yourself.
- **Lint & format:** `deno lint` / `deno fmt` instead of ESLint/Prettier (config lives in `deno.json`'s `lint`/`fmt`
  fields, not separate dotfiles). `deno lint` runs with the `recommended` + `react` rule tags, minus `no-window` /
  `no-window-prefix` -- those two assume Deno-as-runtime code where `window` doesn't exist; this is a browser-facing SPA
  where `window` is correct and expected everywhere in `src/react-app/` and inside Playwright's `page.evaluate()`
  callbacks in `e2e/`, and the actual Worker/DOM boundary is already enforced more precisely by `deno check`'s
  restricted `lib` (see above). One real gap worth knowing about: `deno lint` has no equivalent to
  `eslint-plugin-react-hooks`'s `exhaustive-deps` rule (dependency-array correctness for `useEffect`/`useCallback`) --
  it does have `react-rules-of-hooks` (hooks called unconditionally), which is enabled. This was a deliberate, disclosed
  tradeoff, not an oversight: `exhaustive-deps` caught a real stale-closure bug earlier in this project, and there's
  currently no Deno-native substitute for it -- extra care (or manual review) on `useEffect` dependency arrays is
  warranted until/unless that changes.
- Vite loads `src/react-app/vite.config.ts` with the native config loader. Keep the project root at the repository root
  so Vite and Vitest use the same `cloudflare.config.ts` for the Worker and its bindings.

## Setup

```bash
deno install
deno task gen-dev-vars
deno task cf-typegen
deno task db:migrate:local
deno task dev
```

The local migration and development server share `.cloudflare/state`. After upgrading, run the local migration again to
initialize the new local database. The previous local database stays in `.wrangler/state`. The D1 tasks read the
database ID from `cloudflare.config.ts` and use the SQL files in `migrations/`.

## Scripts

| Command                             | Purpose                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `deno task dev`                     | Vite dev server (Worker + React, hot reload)                                   |
| `deno task build`                   | Build the Worker and SPA into `.cloudflare/output`                             |
| `deno task deploy:check`            | Check existing build output with `cf deploy --prebuilt --dry-run`              |
| `deno task deploy`                  | Build and run `cf deploy --prebuilt` in production CI                          |
| `deno task lint` / `lint:fix`       | `deno lint`                                                                    |
| `deno task format` / `format:check` | `deno fmt`                                                                     |
| `deno task typecheck`               | `deno check` for both the Worker and the React app (see Type checking above)   |
| `deno task test`                    | Vitest (`@cloudflare/vitest-plugin`, runs against a real Workers runtime)      |
| `deno task test:e2e`                | Playwright end-to-end suite (`e2e/`), against a real local dev server          |
| `deno task test:e2e:ui`             | Same, in Playwright's interactive UI mode                                      |
| `deno task cf-typegen`              | Regenerate `.cloudflare/types/index.d.ts` from `cloudflare.config.ts` bindings |

## End-to-end tests

`e2e/` holds a Playwright suite that drives the real app (compose, reveal/PIN, error states, nav, a11y, rate limiting)
against `deno task dev` -- not mocks. First time setup, on top of the steps above:

```bash
deno run -A npm:playwright install --with-deps chromium
deno task test:e2e
```

It starts its own dev server on port 5183 and the production build on port 5184 (see `e2e/playwright.config.ts`). Specs
named `*.built.spec.ts` run against the build, because the dev server applies neither `public/_headers` nor the CSP to
the HTML. Both servers run against your local D1, so run `deno task db:migrate:local` first if you haven't. Each test
uses a synthetic `CF-Connecting-IP` so tests don't share rate-limit buckets with each other (see the comment in
`e2e/fixtures.ts`); `e2e/rate-limit.spec.ts` exercises the limiters directly and deliberately doesn't pin an exact
request-count boundary, since the local rate limiter simulation is approximate under load -- under real CPU contention
(e.g. running the full suite at high worker concurrency) individual rate-limit or timing-sensitive tests can flake;
re-running in isolation is the first thing to try before assuming a regression. A couple of tests are intentionally
marked `test.fail()` with a linked GitHub issue -- they document known bugs found while writing this suite rather than
being disabled outright, and should flip back to plain assertions once the underlying issue is fixed.

## Dependency advisories

`deno audit --frozen --level=high` must stay clean. Run `deno audit --frozen` to see the lower severities as well.
`deno audit --fix` only upgrades direct dependencies; a transitive package needs its entry in `deno.lock` moved to a
patched version within the range its parents allow.

Known remaining advisories, reviewed 2026-12-30. All are moderate, and none of these packages is part of the Worker or
the client bundle:

| Package            | Advisories                                                                                                                                         | Pulled in by                                              | Applicability                                                 | Blocker                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------- |
| `glob@13.0.7`      | [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c)                                                                           | `nyc`, `test-exclude` (via `nyc`, `vite-plugin-istanbul`) | Coverage runs only; patterns come from this repo's own config | `nyc@18.0.0` and `test-exclude@8.0.0` require `glob@^13` |
| `minimatch@10.2.6` | [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | `glob@13`, `test-exclude`                                 | Coverage runs only; patterns come from this repo's own config | `test-exclude@8.0.0` requires `minimatch@^10`            |

## Pull requests

- One focused change per PR. CI (lint, typecheck, test, e2e, build, CodeQL) must be green before merge.
- No secrets, API tokens, or `.dev.vars` in commits — `.env.example` documents required variables without values.
  `gitleaks/gitleaks-action` isn't run in CI (it requires a paid license for org-owned repos); run
  [gitleaks](https://github.com/gitleaks/gitleaks) locally before pushing if you want that check --
  `gitleaks detect --source . --redact -v`.
- Keep generated output and local state under `.cloudflare/` out of source control.
- Security-relevant changes (crypto, PIN handling, storage, headers) should call out the reasoning in the PR
  description, not just the diff.

## Deployment

Production only ever deploys through the `deploy` job in `.github/workflows/ci.yml` -- it runs
`deno task db:migrate:remote` then `deno task deploy` (build + `cf deploy --prebuilt`) against `sharesecret.iuma.dev`,
gated behind every other CI job (lint, typecheck, test, e2e, build) passing, and only on a push to `main`. Merging a PR
to `main` _is_ the deploy step; there's no separate manual trigger, and running `deno task deploy` from a local machine
against production is not part of the intended workflow.

The `deploy` job needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` configured as repository secrets (Settings →
Secrets and variables → Actions) -- the token needs Workers Scripts:Edit, Workers Routes:Edit, and D1:Edit permissions,
scoped to this project's Cloudflare account. Until those secrets exist, the `deploy` job fails after everything else has
already passed; the checks it's gated behind still run and still matter, deploy just can't complete.
