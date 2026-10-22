import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { ProviderSession } from "../src/session.js";
import { encodeState } from "../src/state.js";
import type { CredentialState } from "../src/providers/contract.js";

function saved(expired = true): string {
  const state: CredentialState = {
    provider: "codex",
    authenticatedAt: "2026-01-01T00:00:00.000Z",
    credentials: {
      access_token: "old",
      refresh_token: "refresh",
      expiresAt: expired ? 0 : Date.now() + 3_600_000,
    },
  };
  return encodeState(state);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function deadline(t: TestContext) {
  const controller = new AbortController();
  const original = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === 60_000 ? controller.signal : original(ms),
  );
  return controller;
}
const rotated = () => Response.json({ access_token: "new", expires_in: 3_600 });
const quota = () =>
  Response.json({
    rate_limit: {
      primary_window: { used_percent: 25, limit_window_seconds: 18_000 },
    },
  });
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

// Mock the deadline, not the adapter: exercise real Codex token exchange and quota routing.
test("quota deadline covers token refresh and late results cannot mutate state", async (t) => {
  const timeout = deadline(t);
  const token = deferred<Response>();
  let refreshSignal!: AbortSignal;
  let refreshCalls = 0;
  let quotaCalls = 0;
  const session = new ProviderSession({
    state: saved(),
    fetch: async (input, init) => {
      if (String(input).includes("oauth/token")) {
        refreshSignal = init!.signal!;
        refreshCalls++;
        // Deliberately ignore abort to exercise the public deadline. A retry gets a fresh body.
        return refreshCalls === 1 ? token.promise : rotated();
      }
      if (String(input).includes("/models")) return Response.json({ models: [] });
      quotaCalls++;
      return quota();
    },
  });
  t.after(() => session.close());
  let changes = 0;
  session.onStateChange(() => changes++);
  const pending = session.getQuota();
  assert.ok(refreshSignal);
  timeout.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "cancelled");
  assert.equal(refreshSignal.aborted, true);
  token.resolve(rotated());
  await turn();
  assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "old");
  assert.equal(changes, 0);
  assert.equal(quotaCalls, 0);
  assert.equal(
    (await session.checkAuth()).ok,
    true,
    "abandoned refresh does not poison future reads",
  );
  assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "new");
});

test("quota timeout does not cancel another caller's shared credential refresh", async (t) => {
  const timeout = deadline(t);
  const token = deferred<Response>();
  let refreshSignal!: AbortSignal;
  let refreshCalls = 0;
  const session = new ProviderSession({
    state: saved(),
    fetch: async (input, init) => {
      if (String(input).includes("oauth/token")) {
        refreshCalls++;
        refreshSignal = init!.signal!;
        return token.promise;
      }
      return Response.json({ models: [] });
    },
  });
  t.after(() => session.close());
  const checking = session.checkAuth();
  const reading = session.getQuota();
  assert.equal(refreshCalls, 1);
  timeout.abort();
  assert.equal((await reading).ok, false);
  assert.equal(refreshSignal.aborted, false);
  token.resolve(rotated());
  assert.deepEqual(await checking, { ok: true, value: { valid: true } });
  assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "new");
  assert.equal(refreshCalls, 1);
});

test("a caller joining quota-owned refresh keeps it alive after quota cancellation", async (t) => {
  const timeout = deadline(t);
  const token = deferred<Response>();
  let refreshSignal!: AbortSignal;
  let refreshCalls = 0;
  const session = new ProviderSession({
    state: saved(),
    fetch: async (input, init) => {
      if (String(input).includes("oauth/token")) {
        refreshCalls++;
        refreshSignal = init!.signal!;
        return token.promise;
      }
      return Response.json({ models: [] });
    },
  });
  t.after(() => session.close());
  const reading = session.getQuota();
  const checking = session.checkAuth();
  timeout.abort();
  assert.equal((await reading).ok, false);
  assert.equal(refreshSignal.aborted, false);
  token.resolve(rotated());
  assert.deepEqual(await checking, { ok: true, value: { valid: true } });
  assert.equal(refreshCalls, 1);
});

test("session close settles quota waiting for a noncooperative credential fetch", async () => {
  const token = deferred<Response>();
  let refreshSignal!: AbortSignal;
  const session = new ProviderSession({
    state: saved(),
    fetch: async (_input, init) => {
      refreshSignal = init!.signal!;
      return token.promise;
    },
  });
  const before = session.exportState();
  const reading = session.getQuota();
  await session.close();
  const result = await reading;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "closed");
  assert.equal(refreshSignal.aborted, true);
  token.resolve(rotated());
  await turn();
  assert.equal(session.exportState(), before);
});

test("logout settles quota during refresh without starting a stale quota request", async (t) => {
  const token = deferred<Response>();
  let calls = 0;
  const session = new ProviderSession({
    state: saved(),
    fetch: async () => {
      calls++;
      return token.promise;
    },
  });
  t.after(() => session.close());
  const reading = session.getQuota();
  await session.logout();
  const result = await reading;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "cancelled");
  token.resolve(rotated());
  await turn();
  assert.equal(session.exportState(), null);
  assert.equal(calls, 1);
});

test("quota's original deadline is retained after refresh and aborts quota I/O", async (t) => {
  const timeout = deadline(t);
  const receivedQuota = deferred<void>();
  const stalled = deferred<Response>();
  let quotaSignal!: AbortSignal;
  const session = new ProviderSession({
    state: saved(),
    fetch: async (input, init) => {
      if (String(input).includes("oauth/token")) return rotated();
      quotaSignal = init!.signal!;
      receivedQuota.resolve();
      return stalled.promise;
    },
  });
  t.after(() => session.close());
  const reading = session.getQuota();
  await receivedQuota.promise;
  timeout.abort();
  const result = await reading;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "cancelled");
  assert.equal(quotaSignal.aborted, true);
  stalled.resolve(quota());
  assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "new");
  assert.equal(session.getStats().requestsSent, 0);
});

test("account switch cannot turn an old quota read into the new account's result", async (t) => {
  const token = deferred<Response>();
  let quotaCalls = 0;
  const session = new ProviderSession({
    state: saved(),
    fetch: async (input) => {
      if (String(input).includes("oauth/token")) return token.promise;
      if (String(input).includes("/usage")) quotaCalls++;
      return Response.json({ data: [] });
    },
  });
  t.after(() => session.close());
  const reading = session.getQuota();
  assert.equal(
    (
      await session.connect("openai-compatibility", {
        kind: "api-key",
        apiKey: "another",
        baseURL: "https://example.invalid/v1",
      })
    ).ok,
    true,
  );
  const result = await reading;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "cancelled");
  token.resolve(rotated());
  await turn();
  assert.equal(session.provider, "openai-compatibility");
  assert.equal(JSON.parse(session.exportState()!).credentials.apiKey, "another");
  assert.equal(quotaCalls, 0);
});

test("a state listener closing the session prevents a successful auth result", async () => {
  const session = new ProviderSession({ state: saved(), fetch: async () => rotated() });
  session.onStateChange(() => {
    void session.close();
  });
  const result = await session.checkAuth();
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "closed");
  await session.close();
});

test("socket cancellation includes credential refresh before opening a connection", async (t) => {
  const token = deferred<Response>();
  let refreshSignal!: AbortSignal;
  const session = new ProviderSession({
    state: saved(),
    fetch: async (_input, init) => {
      refreshSignal = init!.signal!;
      return token.promise;
    },
  });
  t.after(() => session.close());
  const controller = new AbortController();
  const opening = session.openResponsesSocket({ signal: controller.signal });
  assert.ok(refreshSignal);
  controller.abort();
  const result = await opening;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "cancelled");
  assert.equal(refreshSignal.aborted, true);
  token.resolve(rotated());
  await turn();
  assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "old");
});

test("SDK request cancellation releases its credential refresh waiter", async (t) => {
  const token = deferred<Response>();
  const refreshing = deferred<void>();
  let refreshSignal!: AbortSignal;
  let inferenceCalls = 0;
  const session = new ProviderSession({
    state: saved(false),
    fetch: async (input, init) => {
      if (String(input).includes("oauth/token")) {
        refreshSignal = init!.signal!;
        refreshing.resolve();
        return token.promise;
      }
      if (String(input).includes("/models")) return Response.json({ models: [] });
      inferenceCalls++;
      return Response.json({});
    },
  });
  t.after(() => session.close());
  const sdk = await session.createSDK({ maxRetries: 0 });
  assert.ok(sdk.ok);
  if (!sdk.ok) return;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 7_200_000);
  const controller = new AbortController();
  const response = sdk.value.responses.create(
    { model: "test", input: "hello" },
    { signal: controller.signal },
  );
  const rejected = assert.rejects(response);
  await refreshing.promise;
  controller.abort();
  await rejected;
  assert.equal(refreshSignal.aborted, true);
  token.resolve(rotated());
  await turn();
  assert.equal(inferenceCalls, 0);
  assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "old");
});

test("SDK cancellation during forced 401 refresh stops the retry", async (t) => {
  const token = deferred<Response>();
  const refreshing = deferred<void>();
  let refreshSignal!: AbortSignal;
  let inferenceCalls = 0;
  const session = new ProviderSession({
    state: saved(false),
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("oauth/token")) {
        refreshSignal = request.signal;
        refreshing.resolve();
        return token.promise;
      }
      if (request.url.includes("/models")) return Response.json({ models: [] });
      inferenceCalls++;
      return Response.json({ error: { message: "expired" } }, { status: 401 });
    },
  });
  t.after(() => session.close());
  const sdk = await session.createSDK({ maxRetries: 0 });
  assert.ok(sdk.ok);
  if (!sdk.ok) return;
  const controller = new AbortController();
  const response = sdk.value.responses.create(
    { model: "test", input: "hello" },
    { signal: controller.signal },
  );
  const rejected = assert.rejects(response);
  await refreshing.promise;
  controller.abort();
  await rejected;
  assert.equal(refreshSignal.aborted, true);
  token.resolve(rotated());
  await turn();
  assert.equal(inferenceCalls, 1);
  assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "old");
});
