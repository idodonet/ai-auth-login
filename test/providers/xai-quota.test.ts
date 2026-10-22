import assert from "node:assert/strict";
import test from "node:test";
import { xai } from "../../src/providers/xai/index.js";
import type { CredentialState, ProviderContext } from "../../src/providers/contract.js";

const state: CredentialState = {
  provider: "xai",
  authenticatedAt: null,
  credentials: { accessToken: "fixture-token", subject: "fixture-user" },
};
const context = (
  fetch: typeof globalThis.fetch,
  signal = new AbortController().signal,
): ProviderContext => ({ fetch, signal });
const weeklyEnd = "2026-10-23T12:00:00.000Z";
const monthlyEnd = "2026-11-01T00:00:00.000Z";
const billing = (weekly: unknown, monthly: unknown) =>
  context(async (url, init) => {
    assert.equal(init?.method ?? "GET", "GET");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-grok-client-version"), "1.0.46");
    assert.equal(headers.get("user-agent"), "grok-pager/1.0.46 grok-shell/1.0.46 (macos; aarch64)");
    assert.equal(headers.get("x-userid"), "fixture-user");
    assert.equal(headers.get("authorization"), "Bearer fixture-token");
    assert.equal(init?.redirect, "error");
    const address = String(url);
    assert.match(
      address,
      /^https:\/\/cli-chat-proxy\.grok\.com\/v1\/billing(?:\?format=credits)?$/,
    );
    return Response.json({ config: address.endsWith("?format=credits") ? weekly : monthly });
  });

test("xAI separates the weekly limit, product usage, and monthly financial balances", async () => {
  const result = await xai.getQuota(
    state,
    billing(
      {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-10-16T12:00:00Z",
          end: weeklyEnd,
        },
        creditUsagePercent: "25",
        productUsage: [
          { product: "grok-build", usagePercent: "20" },
          { product: "grok-chat", usagePercent: 5 },
        ],
      },
      {
        monthlyLimit: { val: "1000" },
        used: { val: "1200" },
        onDemandCap: { val: "500" },
        prepaidBalance: { val: "700" },
        billingPeriodEnd: monthlyEnd,
      },
    ),
  );
  assert.ok(result.ok);
  assert.equal(result.value.windows.length, 1);
  assert.equal(result.value.windows[0].name, "USAGE_PERIOD_TYPE_WEEKLY");
  assert.equal(result.value.windows[0].remainingPercent, 75);
  assert.equal(result.value.windows[0].durationSeconds, 604800);
  assert.equal(result.value.windows[0].resetsAt, weeklyEnd);
  assert.deepEqual(result.value.usageBreakdown, [
    { name: "grok-build", usedPercent: 20 },
    { name: "grok-chat", usedPercent: 5 },
  ]);
  assert.deepEqual(
    result.value.balances?.map(({ name, remaining, resetsAt }) => ({ name, remaining, resetsAt })),
    [
      { name: "monthly", remaining: 0, resetsAt: monthlyEnd },
      { name: "on-demand", remaining: 300, resetsAt: monthlyEnd },
      { name: "prepaid", remaining: 700, resetsAt: null },
    ],
  );
});

test("xAI never borrows monthly usage or rollover for a missing weekly percentage or date", async () => {
  const result = await xai.getQuota(
    state,
    billing(
      {
        current_period: { type: "USAGE_PERIOD_TYPE_WEEKLY" },
        product_usage: [{ product: "grok", usage_percent: 30 }],
      },
      {
        monthly_limit: { val: 1000 },
        used: 500,
        billing_period_end: monthlyEnd,
      },
    ),
  );
  assert.ok(result.ok);
  assert.equal(result.value.windows.length, 1);
  assert.equal(result.value.windows[0].remainingPercent, null);
  assert.equal(result.value.windows[0].resetsAt, null);
  assert.equal(
    result.value.balances?.find((item) => item.name === "monthly")?.resetsAt,
    monthlyEnd,
  );
});

test("xAI omits empty configurations and accepts financial data from either billing endpoint", async () => {
  const empty = await xai.getQuota(state, billing({}, {}));
  assert.equal(empty.ok, false);
  const result = await xai.getQuota(state, billing({ monthlyLimit: 1000, used: 250 }, {}));
  assert.ok(result.ok);
  assert.equal(result.value.windows.length, 0);
  assert.equal(result.value.balances?.find((item) => item.name === "monthly")?.remaining, 750);
});

test("xAI preserves zero percentages and ignores invalid product rows", async () => {
  const result = await xai.getQuota(
    state,
    billing(
      {
        credit_usage_percent: 0,
        current_period: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: weeklyEnd },
        product_usage: [null, false, [], { product: "grok", usage_percent: 0 }],
        monthly_limit: 0,
        used: 0,
      },
      {},
    ),
  );
  assert.ok(result.ok);
  assert.equal(result.value.windows.length, 1);
  assert.equal(result.value.windows[0].remainingPercent, 100);
  assert.deepEqual(result.value.usageBreakdown, [{ name: "grok", usedPercent: 0 }]);
  assert.equal(result.value.balances?.some((item) => item.name === "monthly") ?? false, false);
});

test("xAI preserves partial billing failures without starting paid health generation", async () => {
  let calls = 0;
  const result = await xai.getQuota(
    state,
    context(async (url) => {
      calls++;
      if (String(url).endsWith("?format=credits")) return Response.json({}, { status: 503 });
      return Response.json({ config: { monthlyLimit: 1000, used: 500 } });
    }),
  );
  assert.equal(calls, 2);
  assert.ok(result.ok);
  assert.equal(result.value.windows.length, 0);
  assert.equal(result.value.warnings?.[0].source, "weekly-billing");
  assert.equal(
    result.value.balances?.find((item) => item.name === "monthly")?.remainingPercent,
    50,
  );
});

test("xAI cancellation cannot be turned into partial quota success", async () => {
  const controller = new AbortController();
  const result = await xai.getQuota(
    state,
    context(async (url) => {
      if (!String(url).endsWith("?format=credits")) controller.abort();
      return Response.json({ config: { creditUsagePercent: 10 } });
    }, controller.signal),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "cancelled");
});

test("xAI does not turn a weekly billingPeriodEnd fallback into a second monthly balance", async () => {
  const result = await xai.getQuota(
    state,
    billing(
      {
        creditUsagePercent: 10,
        billingPeriodEnd: weeklyEnd,
      },
      {},
    ),
  );
  assert.ok(result.ok);
  assert.equal(result.value.windows.length, 1);
  assert.equal(result.value.windows[0].resetsAt, weeklyEnd);
  assert.equal(result.value.balances, undefined);
});
