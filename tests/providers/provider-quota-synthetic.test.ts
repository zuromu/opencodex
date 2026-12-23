import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../src/providers/quota";
import type { OcxConfig } from "../../src/types";

const originalFetch = globalThis.fetch;
const previousOpencodexHome = process.env.OPENCODEX_HOME;

function keyQuotaConfig(name: string, baseUrl: string, apiKey = `${name}-secret`): OcxConfig {
  return {
    defaultProvider: name,
    providers: {
      [name]: { adapter: "openai-chat", authMode: "key", baseUrl, apiKey },
    },
  } as OcxConfig;
}

beforeEach(() => {
  process.env.OPENCODEX_HOME = mkdtempSync(join(tmpdir(), "ocx-quota-synthetic-"));
  clearProviderQuotaCache();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearProviderQuotaCache();
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
});

test("Synthetic quota maps the subscription, search and weekly plan payload", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({
    subscription: { limit: 500, requests: 125, renewsAt: "2026-12-23T00:39:26Z" },
    search: { hourly: { limit: 250, requests: 25, renewsAt: "2026-12-22T20:39:26Z" } },
    planWeeklyLimit: { nextRegenAt: "2026-12-22T20:40:06Z", percentRemaining: 31.18, nextRegenPercent: 2 },
  }), { status: 200 })) as typeof fetch;

  const result = await fetchProviderQuotaReports(keyQuotaConfig("synthetic", "https://api.synthetic.new/v2"), true);

  expect(result.reports).toHaveLength(1);
  expect(result.reports[0]?.source).toBe("synthetic:quotas");
  expect(result.reports[0]?.quota.fiveHourPercent).toBe(25);
  expect(result.reports[0]?.quota.fiveHourResetAt).toBe(Date.parse("2026-12-23T00:39:26Z"));
  expect(result.reports[0]?.quota.weeklyPercent).toBe(68.82);
  // nextRegenAt is the next regeneration event, not the full weekly reset.
  expect(result.reports[0]?.quota.weeklyResetAt).toBeUndefined();
  expect(result.reports[0]?.quota.customWindows).toEqual([
    { label: "Search hourly", percent: 10, resetAt: Date.parse("2026-12-22T20:39:26Z") },
  ]);
});

test("Synthetic quota ignores a zero or invalid request limit without dropping sibling windows", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({
    subscription: { limit: 0, requests: 5, renewsAt: "2026-12-23T00:39:26Z" },
    search: { hourly: { limit: -10, requests: 5 } },
    planWeeklyLimit: { percentRemaining: 31.18 },
  }), { status: 200 })) as typeof fetch;

  const result = await fetchProviderQuotaReports(keyQuotaConfig("synthetic", "https://api.synthetic.new/v2"), true);

  expect(result.reports).toHaveLength(1);
  expect(result.reports[0]?.quota.fiveHourPercent).toBeUndefined();
  expect(result.reports[0]?.quota.fiveHourResetAt).toBeUndefined();
  expect(result.reports[0]?.quota.customWindows ?? []).toEqual([]);
  expect(result.reports[0]?.quota.weeklyPercent).toBe(68.82);
});
