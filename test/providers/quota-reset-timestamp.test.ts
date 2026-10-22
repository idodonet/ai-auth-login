import assert from "node:assert/strict";
import test from "node:test";
import { resetTimestamp, timestamp } from "../../src/providers/quota.js";
import { antigravity } from "../../src/providers/antigravity/index.js";
import { claude } from "../../src/providers/claude/index.js";
import { xai } from "../../src/providers/xai/index.js";
import type { ProviderAdapter } from "../../src/providers/contract.js";

// Encodings supported by management-center 714de076 utils/quota/resetInstants.ts.
// These are structural fixtures, not captured account responses.
const resetSeconds = 1800000000;
const resetISO = "2027-01-15T08:00:00.000Z";
const formats = [
  resetSeconds,
  String(resetSeconds),
  resetSeconds * 1000,
  String(resetSeconds * 1000),
  resetISO,
];

test("Quota reset timestamps accept seconds, milliseconds, numeric strings, and ISO precision", () => {
  for (const value of formats) assert.equal(resetTimestamp(value), resetISO);
  assert.equal(resetTimestamp(" 2027-01-15T08:00:00.123456789Z "), "2027-01-15T08:00:00.123Z");
  // A real ISO epoch remains an instant; ambiguous numeric zero is not a reset.
  assert.equal(resetTimestamp("1970-01-01T00:00:00Z"), "1970-01-01T00:00:00.000Z");
  for (const value of [
    0,
    "0",
    -1,
    "-1",
    null,
    undefined,
    false,
    "",
    "  ",
    {},
    [],
    NaN,
    Infinity,
    "invalid",
    8.64e15 + 1,
  ]) {
    assert.equal(resetTimestamp(value), null, String(value));
  }
  assert.equal(
    timestamp(0),
    "1970-01-01T00:00:00.000Z",
    "Do not change existing timestamp callers",
  );
});

async function read(adapter: ProviderAdapter, response: (url: string) => unknown) {
  const result = await adapter.getQuota(
    {
      provider: adapter.descriptor.id,
      authenticatedAt: null,
      credentials: { accessToken: "fixture-token", project: "fixture-project" },
    },
    {
      signal: new AbortController().signal,
      fetch: async (url) => Response.json(response(String(url))),
    },
  );
  assert.ok(result.ok);
  return result.value;
}

test("Claude preserves reset encodings for plan limits, scoped limits and balances", async () => {
  for (const value of formats) {
    const quota = await read(claude, () => ({
      five_hour: { utilization: 10, resets_at: value },
      limits: [
        {
          kind: "weekly_scoped",
          scope: { model: { display_name: "Fable" } },
          percent: 20,
          resets_at: value,
        },
      ],
      iguana_necktie: { utilization: 30, remaining_dollars: 70, resets_at: value },
    }));
    assert.deepEqual(
      quota.windows.map((window) => window.resetsAt),
      [resetISO, resetISO],
    );
    assert.equal(quota.balances?.[0]?.resetsAt, resetISO);
  }
});

test("Antigravity preserves reset encodings without creating extra quota buckets", async () => {
  for (const value of formats) {
    const quota = await read(antigravity, () => ({
      groups: [
        {
          displayName: "Gemini",
          buckets: [
            {
              bucketId: "weekly",
              window: "weekly",
              remainingFraction: 1,
              resetTime: value,
            },
          ],
        },
      ],
    }));
    assert.equal(quota.windows.length, 1);
    assert.equal(quota.windows[0]?.resetsAt, resetISO);
  }
});

test("xAI preserves separate weekly and billing clocks in Unix string and millisecond encodings", async () => {
  const quota = await read(xai, (url) => ({
    config: url.includes("?format=credits")
      ? {
          currentPeriod: {
            type: "USAGE_PERIOD_TYPE_WEEKLY",
            start: String(resetSeconds - 604800),
            end: String(resetSeconds),
          },
          creditUsagePercent: 20,
        }
      : {
          monthlyLimit: { val: "1000" },
          used: { val: "250" },
          billingPeriodEnd: (resetSeconds + 86400) * 1000,
        },
  }));
  assert.equal(quota.windows[0]?.resetsAt, resetISO);
  assert.equal(quota.windows[0]?.durationSeconds, 604800);
  assert.equal(quota.balances?.[0]?.resetsAt, "2027-01-16T08:00:00.000Z");
});
