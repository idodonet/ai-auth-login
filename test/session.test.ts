import assert from "node:assert/strict";
import test from "node:test";
import { ProviderSession } from "../src/session.js";
import { NativeTransport } from "../src/native.js";
import { decodeState, encodeState } from "../src/state.js";
import type { CredentialState } from "../src/providers/contract.js";

const authFetch: typeof globalThis.fetch = async () => Response.json({ models: [] });
const state = (expired = false): CredentialState => ({
  provider: "codex",
  authenticatedAt: "2026-01-01T00:00:00.000Z",
  credentials: {
    access_token: "old",
    refresh_token: "refresh",
    expiresAt: expired ? 0 : Date.now() + 3600_000,
  },
});

test("restored state is validated; close preserves it and removes listeners", async () => {
  assert.equal(decodeState('{"version":88}').ok, false);
  assert.equal(
    decodeState('{"version":1,"provider":"unknown","credentials":{},"authenticatedAt":null}').ok,
    false,
  );
  const session = new ProviderSession({ state: encodeState(state()), fetch: authFetch });
  assert.equal(session.provider, "codex");
  assert.deepEqual(await session.checkAuth(), { valid: true });
  const saved = session.exportState();
  let events = 0;
  session.onStateChange(() => events++);
  await session.close();
  await session.close();
  assert.equal(session.exportState(), saved);
  assert.equal(events, 0);
  await assert.rejects(session.checkAuth(), (error: unknown) => {
    const sessionError = error as { code?: string; message?: string; retryable?: boolean };
    return (
      sessionError.code === "closed" &&
      sessionError.message === "Session is closed." &&
      sessionError.retryable === false
    );
  });
});

test("single-flight refresh emits once and old refresh cannot restore logged-out state", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  let resolve!: (response: Response) => void;
  globalThis.fetch = async (input) => {
    if (!String(input).includes("oauth/token")) {
      return Response.json({ models: [] });
    }
    calls++;
    return new Promise<Response>((done) => {
      resolve = done;
    });
  };
  try {
    const session = new ProviderSession({
      state: encodeState(state(true)),
      fetch: globalThis.fetch,
    });
    let events = 0;
    session.onStateChange(() => {
      events++;
      throw new Error("storage failed");
    });
    const first = session.checkAuth();
    const second = session.checkAuth();
    assert.equal(calls, 1);
    resolve(Response.json({ access_token: "new", expires_in: 3600 }));
    await first;
    await second;
    assert.equal(events, 1);
    assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "new");
    await session.close();
    const late = new ProviderSession({ state: encodeState(state(true)), fetch: globalThis.fetch });
    const pending = late.checkAuth();
    await late.logout();
    resolve(Response.json({ access_token: "too-late", expires_in: 3600 }));
    await assert.rejects(pending);
    assert.equal(late.exportState(), null);
    await late.close();
  } finally {
    globalThis.fetch = original;
  }
});

test("SDK models use adapter discovery; supplied fetch, auth ownership and SDK generation", async () => {
  const session = new ProviderSession({ state: encodeState(state()), fetch: authFetch });
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (new URL(request.url).pathname.endsWith("/models")) {
      return Response.json({ models: [{ slug: "test-model", display_name: "Test" }] });
    }
    return new Response(
      'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const made = await session.createSDK({
    fetch,
    maxRetries: 0,
    defaultHeaders: { authorization: "Bearer override" },
  });
  const beforeModels = requests.length;
  const models = await made.models.list();
  assert.ok(models.data.some((model) => model.id === "gpt-6.1-sol"));
  assert.ok(models.data.some((model) => model.id === "gpt-image-2"));
  assert.equal(requests.length, beforeModels);
  assert.equal(session.getStats().requestsSent, 0);
  await made.responses.create(
    { model: "test-model", input: "hello" },
    { headers: { authorization: "Bearer attacker", "x-api-key": "attacker" } },
  );
  assert.equal(session.getStats().requestsSent, 1);
  const generationRequest = requests.at(-1)!;
  assert.equal(generationRequest.headers.get("authorization"), "Bearer old");
  assert.equal(generationRequest.headers.get("x-api-key"), null);
  await session.logout();
  const before = requests.length;
  await assert.rejects(made.models.list());
  assert.equal(requests.length, before);
  await session.close();
});

test("a generation is limited by the SDK timeout, not by the ten-minute default", async (t) => {
  const tenMinutes = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) =>
    milliseconds === 600_000 ? tenMinutes.signal : realTimeout(milliseconds),
  );
  const session = new ProviderSession({ state: encodeState(state()), fetch: authFetch });
  let aborted: boolean | undefined;
  const made = await session.createSDK({
    timeout: 900_000,
    maxRetries: 0,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (!new URL(request.url).pathname.endsWith("/responses")) return authFetch(request);
      tenMinutes.abort();
      aborted = request.signal.aborted;
      return new Response(
        'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","output":[]}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  await made.responses.create({ model: "test-model", input: "hello" });
  assert.equal(aborted, false);
  await session.close();
});

test(
  "401 rotates OAuth credentials once without waiting for discarded response cleanup",
  { timeout: 3000 },
  async () => {
    let inference = 0;
    let refreshes = 0;
    const seen: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("oauth/token")) {
        refreshes++;
        return Response.json({ access_token: "rotated", expires_in: 3600 });
      }
      if (new URL(request.url).pathname.endsWith("/models")) {
        return Response.json({ models: [] });
      }
      inference++;
      seen.push(request.headers.get("authorization")!);
      if (inference === 1) {
        return new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }), {
          status: 401,
        });
      }
      return new Response(
        'data: {"type":"response.completed","response":{"id":"resp_ok","object":"response","output":[]}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    const session = new ProviderSession({ state: encodeState(state()), fetch });
    const sdk = await session.createSDK({ maxRetries: 0 });
    let changes = 0;
    session.onStateChange(() => changes++);
    await sdk.responses.create({ model: "test", input: "hello" });
    assert.deepEqual(seen, ["Bearer old", "Bearer rotated"]);
    assert.equal(refreshes, 1);
    assert.equal(changes, 1);
    assert.equal(session.getStats().requestsSent, 2);
    assert.equal(session.getStats().requestsFailed, 1);
    assert.equal(JSON.parse(session.exportState()!).credentials.access_token, "rotated");
    await session.close();
  },
);

test("closing inside a state listener stops dispatch and preserves committed state", async () => {
  const session = new ProviderSession();
  let later = 0;
  session.onStateChange(() => {
    void session.close();
  });
  session.onStateChange(() => {
    later++;
  });
  await session.connect("openai-compatibility", {
    kind: "api-key",
    apiKey: "secret",
    baseURL: "https://upstream.invalid/v1",
  });
  assert.equal(later, 0);
  assert.equal(session.provider, "openai-compatibility");
  assert.ok(session.exportState());
  await assert.rejects(session.checkAuth());
});

test("logout inside a state listener does not persist the superseded credentials", async () => {
  const session = new ProviderSession();
  const saved: (string | null)[] = [];
  session.onStateChange((state) => {
    if (state !== null) {
      void session.logout();
    }
  });
  session.onStateChange((state) => saved.push(state));
  await session.connect("openai-compatibility", {
    kind: "api-key",
    apiKey: "synthetic",
    baseURL: "https://upstream.invalid/v1",
  });
  assert.deepEqual(saved, [null]);
  assert.equal(session.exportState(), null);
  await session.close();
});

test("logout emits its own state before a newer connection can commit", async (t) => {
  const session = new ProviderSession({ state: encodeState(state()), fetch: authFetch });
  const originalClose = NativeTransport.prototype.close;
  let release!: () => void;
  const closing = new Promise<void>((resolve) => {
    release = resolve;
  });
  let closeCalls = 0;
  t.mock.method(NativeTransport.prototype, "close", async function (this: NativeTransport) {
    if (++closeCalls === 1) await closing;
    await originalClose.call(this);
  });
  const events: (string | null)[] = [];
  session.onStateChange((saved) => events.push(saved));
  const loggingOut = session.logout();
  try {
    await session.connect("openai-compatibility", {
      kind: "api-key",
      apiKey: "new-connection",
      baseURL: "https://upstream.invalid/v1",
    });
    const connected = session.exportState();
    assert.ok(connected);
    release();
    await loggingOut;
    assert.deepEqual(events, [null, connected]);
    assert.equal(session.exportState(), connected);
  } finally {
    release();
    await loggingOut;
    await session.close();
  }
});

test("refresh rotation is persisted even when subsequent validation fails", async () => {
  const refreshTokens: unknown[] = [];
  const session = new ProviderSession({
    state: encodeState(state(true)),
    fetch: async (input, init) => {
      if (String(input).includes("oauth/token")) {
        refreshTokens.push(new URLSearchParams(String(init?.body)).get("refresh_token"));
        return Response.json({
          access_token: "rotated",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
        });
      }
      return Response.json({ error: "temporary" }, { status: 503 });
    },
  });
  await assert.rejects(session.checkAuth());
  assert.deepEqual(refreshTokens, ["refresh"]);
  assert.equal(JSON.parse(session.exportState()!).credentials.refresh_token, "rotated-refresh");
  await assert.rejects(session.checkAuth());
  await session.getAccount();
  assert.deepEqual(refreshTokens, ["refresh"]);
  await session.close();
});

test(
  "SDK retry waits honor cancellation and reject hints beyond the request timeout",
  { timeout: 3000 },
  async () => {
    const controller = new AbortController();
    const unavailable = new AbortController();
    let attempts = 0;
    const session = new ProviderSession({
      state: JSON.stringify({
        version: 1,
        provider: "openai-compatibility",
        authenticatedAt: null,
        credentials: { apiKey: "fixture", baseURL: "https://fixture.example/v1" },
      }),
      replay: false,
      fetch: async (input, init) => {
        if (new Request(input, init).method === "GET") return Response.json({ data: [] });
        attempts++;
        if (attempts === 1) {
          setTimeout(() => controller.abort(), 60);
          return new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }), {
            status: 429,
            headers: { "retry-after": "5" },
          });
        }
        if (attempts === 4) return Response.json({ choices: [] });
        if (attempts === 6) {
          setTimeout(() => unavailable.abort(), 20);
          return Response.json({}, { status: 503 });
        }
        if (attempts === 7)
          return new Response(new ReadableStream(), {
            status: 429,
            headers: { "retry-after": "10" },
          });
        return Response.json(
          { error: { message: "Fixture exhausted" } },
          {
            status: 429,
            headers: {
              "retry-after": attempts === 3 ? ".01" : attempts === 5 ? "9007199254740992" : "5",
            },
          },
        );
      },
    });
    try {
      await assert.rejects(session.createSDK({ maxRetries: -1 }), /maxRetries/);
      const sdk = await session.createSDK({ maxRetries: 1, timeout: 10_000 });
      const body = { model: "fixture", messages: [{ role: "user" as const, content: "hi" }] };
      await assert.rejects(sdk.chat.completions.create(body, { maxRetries: -1 }), /maxRetries/);
      assert.equal(attempts, 0);
      await assert.rejects(
        sdk.chat.completions.create(body, { signal: controller.signal }),
        /aborted/,
      );
      assert.equal(attempts, 1);
      await assert.rejects(
        sdk.chat.completions.create(body, { timeout: 1000 }),
        (error: unknown) =>
          error instanceof Error &&
          "status" in error &&
          error.status === 429 &&
          "headers" in error &&
          error.headers instanceof Headers &&
          error.headers.get("retry-after") === "5",
      );
      assert.equal(attempts, 2);
      assert.deepEqual((await sdk.chat.completions.create(body, { timeout: 250 })).choices, []);
      assert.equal(attempts, 4);
      await assert.rejects(sdk.chat.completions.create(body, { timeout: 650 }), { status: 429 });
      assert.equal(attempts, 5);
      await assert.rejects(
        sdk.chat.completions.create(body, { signal: unavailable.signal }),
        /aborted/,
      );
      assert.equal(attempts, 6);
      await assert.rejects(sdk.chat.completions.create(body, { timeout: 100 }), { status: 429 });
      assert.equal(attempts, 7);
    } finally {
      await session.close();
    }
  },
);
