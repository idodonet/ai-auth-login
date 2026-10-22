import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QuotaDetails } from "../src/client/AccountPanel";
import type { Quota, QuotaWindow } from "../../src/types";

const now = Date.parse("2026-10-22T12:00:00Z");
const window = (name: string, remainingPercent: number | null): QuotaWindow => ({
  id: name,
  name,
  model: null,
  durationSeconds: null,
  remainingPercent,
  remaining: null,
  limit: null,
  unit: null,
  resetsAt: null,
});
const render = (quota: Quota) => renderToStaticMarkup(createElement(QuotaDetails, { quota, now }));

test("quota presentation preserves provider groups, unknown values and exhausted zero", () => {
  const group = { id: "gemini", name: "Gemini Models", description: "Shared Gemini quota" };
  const html = render({
    supported: true,
    checkedAt: new Date(now).toISOString(),
    windows: [
      { ...window("Weekly", 0), group, resetsAt: "2026-10-22T13:00:00Z" },
      { ...window("Five Hour", null), group },
      { ...window("Argon Weekly", 100), group: { id: "argon", name: "Gemini 4 Argon" } },
    ],
  });
  assert.equal((html.match(/<h3>Gemini Models<\/h3>/g) ?? []).length, 1);
  assert.equal((html.match(/<h3>Gemini 4 Argon<\/h3>/g) ?? []).length, 1);
  assert.equal((html.match(/<progress /g) ?? []).length, 2);
  assert.match(html, /0% remaining/);
  assert.match(html, /Remaining unknown/);
  assert.match(html, /Shared Gemini quota/);
  assert.match(html, /Resets in 1h 0m 0s/);
  assert.doesNotMatch(html, /NaN/);
});

test("balances, usage breakdown and partial failures render without quota windows", () => {
  const html = render({
    supported: true,
    checkedAt: new Date(now).toISOString(),
    windows: [],
    balances: [
      {
        id: "credit",
        name: "Prepaid",
        remainingPercent: null,
        remaining: 0,
        limit: 1000,
        unit: "usd-cents",
        resetsAt: null,
      },
      {
        name: "Unlimited budget",
        remainingPercent: null,
        remaining: null,
        limit: null,
        unit: "usd",
        resetsAt: null,
        unlimited: true,
      },
      {
        name: "Unknown budget",
        remainingPercent: null,
        remaining: null,
        limit: null,
        unit: "credits",
        resetsAt: null,
      },
    ],
    usageBreakdown: [
      { name: "Grok", usedPercent: 25 },
      { name: "Unused", usedPercent: 0 },
      { name: "Unknown", usedPercent: null },
    ],
    warnings: [{ source: "billing-endpoint", message: "Billing information could not be loaded." }],
  });
  assert.match(html, /\$0\.00 \/ \$10\.00 remaining/);
  assert.match(html, /Unlimited/);
  assert.match(html, /Remaining unknown/);
  assert.match(html, /25% used/);
  assert.match(html, /0% used/);
  assert.match(html, /Usage unknown/);
  assert.doesNotMatch(html, /75% remaining/);
  assert.match(html, /Some usage information is unavailable/);
  assert.match(html, /Billing information could not be loaded/);
  assert.doesNotMatch(html, /billing-endpoint/);
  assert.equal((html.match(/<progress /g) ?? []).length, 2);
});

test("weekly quota windows display distinct scopes without repeating model labels", () => {
  const html = render({
    supported: true,
    checkedAt: new Date(now).toISOString(),
    windows: [
      { ...window("Weekly", 80), id: "review-weekly", scope: "Code review" },
      { ...window("Weekly", 60), id: "spark-weekly", scope: "Spark" },
      { ...window("Weekly", 40), id: "model-weekly", model: "gpt-model", scope: "gpt-model" },
    ],
  });
  const rows = html.match(/<div class="quota">.*?<\/div>/g) ?? [];
  assert.equal(rows.length, 3);
  assert.match(rows[0], /80% remaining.*<small>Code review<\/small>/);
  assert.match(rows[1], /60% remaining.*<small>Spark<\/small>/);
  assert.equal((rows[2].match(/<small>gpt-model<\/small>/g) ?? []).length, 1);
});

test("provider-supplied quota names stay unchanged and invalid reset times stay unknown", () => {
  const html = render({
    supported: true,
    checkedAt: new Date(now).toISOString(),
    windows: [{ ...window("USAGE_PERIOD_TYPE_WEEKLY", 100), resetsAt: "invalid" }],
  });
  assert.match(html, /USAGE_PERIOD_TYPE_WEEKLY/);
  assert.match(html, /Reset time unknown/);
  assert.doesNotMatch(html, /NaN/);
});
