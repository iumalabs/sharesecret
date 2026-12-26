import { bindings, defineConfig, triggers } from "cf/config";

export const databaseId = "a87d7559-4ccd-4d5f-bf6d-a5d1c5046a7e";

export default defineConfig({
  worker: {
    name: "sharesecret",
    entrypoint: "src/worker/index.ts",
    compatibilityDate: "2026-08-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    assets: { notFoundHandling: "single-page-application" },
    domains: ["sharesecret.iuma.dev"],
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ name: "sharesecret-db", id: databaseId }),
      PIN_HASH_PEPPER: bindings.secret(),
      RATE_LIMITER_CREATE: bindings.rateLimit({ namespace: "1001", simple: { limit: 20, period: 60 } }),
      RATE_LIMITER_REVEAL: bindings.rateLimit({ namespace: "1002", simple: { limit: 10, period: 60 } }),
    },
  },
});
