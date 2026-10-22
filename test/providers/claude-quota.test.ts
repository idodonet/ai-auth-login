import test from "node:test";
import assert from "node:assert/strict";
import { claude } from "../../src/providers/claude/index.js";
import type { CredentialState } from "../../src/providers/contract.js";

const state: CredentialState = {
  provider: "claude",
  authenticatedAt: "2026-01-01T00:00:00Z",
  credentials: { accessToken: "fixture-token" },
};
const read = async (payload: unknown) => {
  const result = await claude.getQuota(state, {
    signal: new AbortController().signal,
    fetch: async (url, init) => {
      assert.equal(String(url), "https://api.anthropic.com/api/oauth/usage");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer fixture-token");
      assert.equal(headers.get("accept"), "application/json");
      assert.equal(headers.get("anthropic-beta"), "oauth-2025-04-20");
      assert.equal(headers.get("user-agent"), "claude-cli/2.1.280 (external, cli)");
      assert.equal(init?.redirect, "error");
      return Response.json(payload);
    },
  });
  if (!result.ok) assert.fail(result.error.message);
  return result.value;
};

// Fixture values from management-center 714de076 tests/fixtures/claude-oauth-usage.json.
// The SDK reports remaining percentages and separates monetary data into balances.
test("Claude upstream usage fixture preserves three plan limits and three balances", async () => {
  const value = await read({
    five_hour: { utilization: 42.5, resets_at: "2026-10-09T18:00:00Z" },
    seven_day: { utilization: 16, resets_at: "2026-10-15T09:00:00Z" },
    seven_day_sonnet: { utilization: 10, resets_at: "2026-10-15T09:00:00Z" },
    extra_usage: {
      is_enabled: true,
      monthly_limit: 5000,
      used_credits: 1250,
      utilization: 25,
      currency: "USD",
    },
    iguana_necktie: {
      limit_dollars: 100,
      used_dollars: 5.043595,
      remaining_dollars: 94.956405,
      utilization: 5.043595,
      resets_at: "2026-11-01T00:00:00Z",
    },
    additional_credit_balance: {
      limit_dollars: 20,
      used_dollars: 0,
      remaining_dollars: 20,
      utilization: 0,
      resets_at: null,
    },
    unrelated: { utilization: 99 },
  });
  assert.deepEqual(
    value.windows.map((item) => [item.id, item.remainingPercent]),
    [
      ["five-hour", 57.5],
      ["seven-day", 84],
      ["seven-day-sonnet", 90],
    ],
  );
  assert.deepEqual(
    value.balances?.map((item) => [item.id, item.remaining, item.unit]),
    [
      ["iguana_necktie", 94.956405, "usd"],
      ["additional_credit_balance", 20, "usd"],
      ["extra-usage", 3750, "usd-cents"],
    ],
  );
  assert.equal(value.windows[0].durationSeconds, 18000);
  assert.equal(value.windows[1].durationSeconds, 604800);
});

test("Claude disabled extra usage and unknown objects do not become plan limits", async () => {
  const value = await read({
    five_hour: { utilization: null, resets_at: null },
    seven_day: { utilization: "100", resets_at: null },
    extra_usage: { is_enabled: false, utilization: 50, monthly_limit: 1000, used_credits: 500 },
    unrelated: { utilization: 50, resets_at: "2026-10-15T09:00:00Z" },
    seven_day_sonnet: { resets_at: "2026-10-15T09:00:00Z" },
  });
  assert.deepEqual(
    value.windows.map((item) => [item.name, item.remainingPercent]),
    [
      ["five_hour", null],
      ["seven_day", 0],
    ],
  );
  assert.deepEqual(value.balances, []);
});

// Scoped-limit shapes and active preference from upstream tests/claudeFableQuota.test.ts.
test("Claude active scoped Fable replaces the legacy weekly alias without duplicating it", async () => {
  const value = await read({
    iguana_necktie: { utilization: 90, resets_at: "2026-07-28T10:00:00Z" },
    limits: [
      { kind: "weekly_scoped", percent: 99, scope: { model: { display_name: "Sonnet" } } },
      {
        kind: "weekly_scoped",
        percent: 75,
        is_active: false,
        scope: { model: { display_name: "Fable" } },
      },
      {
        kind: " WEEKLY_SCOPED ",
        percent: "64",
        is_active: true,
        resets_at: "2026-07-27T10:00:00.000000+00:00",
        scope: { model: { display_name: " Fable 5 " } },
      },
    ],
  });
  assert.equal(value.windows.length, 1);
  assert.equal(value.windows[0].id, "seven-day-fable");
  assert.equal(value.windows[0].remainingPercent, 36);
  assert.equal(value.windows[0].durationSeconds, 604800);
  assert.equal(value.windows[0].resetsAt, "2026-07-27T10:00:00.000Z");
});

test("Claude partial cloud credits stay financial while scoped Fable stays weekly", async () => {
  const value = await read({
    iguana_necktie: { utilization: "5", remaining_dollars: "95", resets_at: null },
    limits: [{ kind: "weekly_scoped", percent: 64, scope: { model: { display_name: "Fable" } } }],
  });
  assert.equal(value.windows.length, 1);
  assert.equal(value.windows[0].id, "seven-day-fable");
  assert.deepEqual(value.balances, [
    {
      id: "iguana_necktie",
      name: "iguana_necktie",
      remainingPercent: 95,
      remaining: 95,
      limit: null,
      unit: "usd",
      resetsAt: null,
    },
  ]);
  const legacy = await read({ iguana_necktie: { utilization: 5, resets_at: null } });
  assert.equal(legacy.windows[0].id, "seven-day-fable");
  assert.equal(legacy.windows[0].durationSeconds, 604800);
  assert.deepEqual(legacy.balances, []);
});

test("Claude rejects unrecognized quota bodies but preserves recognized null observations", async () => {
  for (const payload of [{}, { arbitrary: { utilization: 12 } }]) {
    const result = await claude.getQuota(state, {
      signal: new AbortController().signal,
      fetch: async () => Response.json(payload),
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "provider-error");
  }
  const value = await read({ five_hour: null, seven_day: null, extra_usage: null });
  assert.deepEqual(value.windows, []);
  assert.deepEqual(value.balances, []);
  let calls = 0;
  const apiKey = await claude.getQuota(
    { ...state, credentials: { apiKey: "key" } },
    {
      signal: new AbortController().signal,
      fetch: async () => {
        calls++;
        throw new Error("unexpected request");
      },
    },
  );
  assert.equal(apiKey.ok && apiKey.value.supported, false);
  assert.equal(calls, 0);
});
