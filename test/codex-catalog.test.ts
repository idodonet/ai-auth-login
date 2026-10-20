import assert from "node:assert/strict";
import test from "node:test";
import { ProviderSession } from "../src/session.js";
import { encodeState } from "../src/state.js";
import { codex } from "../src/providers/codex/index.js";
import type { CredentialState } from "../src/providers/contract.js";

const state = (plan: string): CredentialState => ({
  provider: "codex",
  authenticatedAt: null,
  credentials: {
    access_token: "fixture",
    expiresAt: Date.now() + 3600_000,
    id_token: `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: plan } })).toString("base64url")}.fixture`,
  },
});

test("OAuth discovery uses CLIProxyAPI tier catalogs, including builtins, without account HTTP calls", async () => {
  const catalogs = new Map<string, string[]>();
  for (const plan of ["free", "plus", "pro", "team", "business", "go", "unknown", " PLUS "]) {
    let calls = 0;
    const session = new ProviderSession({
      state: encodeState(state(plan)),
      fetch: async () => {
        calls++;
        return Response.json({ models: [] });
      },
    });
    try {
      const result = await session.listModels();
      assert.ok(result.ok);
      assert.equal(calls, 0);
      const ids = result.value.map((model) => model.id);
      catalogs.set(plan, ids);
      assert.equal(new Set(ids).size, ids.length);
      assert.ok(ids.includes("gpt-image-2"));
      assert.ok(ids.includes("gpt-6-luna"));
      assert.equal(ids.includes("gpt-6.1-sol"), plan !== "free");
      const sdk = await session.createSDK({ maxRetries: 0 });
      assert.ok(sdk.ok);
      const beforeModels = calls;
      assert.deepEqual(
        (await sdk.value.models.list()).data.map((model) => model.id),
        ids,
      );
      assert.equal(calls, beforeModels);
    } finally {
      await session.close();
    }
  }
  assert.deepEqual(catalogs.get("unknown"), catalogs.get("pro"));
  assert.deepEqual(catalogs.get(" PLUS "), catalogs.get("plus"));
  assert.deepEqual(catalogs.get("business"), catalogs.get("team"));
  assert.deepEqual(catalogs.get("go"), catalogs.get("team"));
});

test("API-key discovery remains live and sends the installed desktop's normalized version", async () => {
  const result = await codex.listModels(
    { ...state(""), credentials: { apiKey: "fixture" } },
    {
      signal: new AbortController().signal,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).searchParams.get("client_version"), "0.163.0");
        assert.match(request.headers.get("user-agent")!, /^codex-tui\/0\.163\.0 /);
        return Response.json({ models: [{ slug: "gateway-model" }] });
      },
      codexModels: async () => {
        throw new Error("API keys must not use an OAuth plan catalog");
      },
    },
  );
  assert.ok(result.ok);
  assert.equal(result.value[0]?.id, "gateway-model");
});
