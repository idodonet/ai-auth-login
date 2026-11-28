import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { antigravity } from "../../src/providers/antigravity/index.js";
import type { CredentialState, ProviderContext } from "../../src/providers/contract.js";

const state: CredentialState = {
  provider: "antigravity",
  authenticatedAt: "2026-01-01T00:00:00Z",
  credentials: {
    accessToken: "old-token",
    refreshToken: "refresh",
    expiresAt: "2020-01-01T00:00:00Z",
    project: "project",
    email: "a@example.test",
    plan: "free-tier",
  },
};
function context(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): ProviderContext {
  return {
    signal: new AbortController().signal,
    fetch: (async (input, init) => handler(String(input), init)) as typeof fetch,
  };
}

test("Antigravity callback binds state, exchanges credentials, discovers project and account", async () => {
  const calls: string[] = [];
  const ctx = context((url, init) => {
    calls.push(url);
    if (url.includes("/token")) {
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.ok(form.get("code_verifier"));
      return Response.json({ access_token: "token", refresh_token: "refresh", expires_in: 3600 });
    }
    if (url.includes("userinfo")) {
      return Response.json({ id: "account", email: "a@example.test" });
    }
    return Response.json({
      cloudaicompanionProject: { id: "project" },
      currentTier: { id: "free-tier" },
    });
  });
  const started = await antigravity.beginAuth(ctx);
  assert.ok(started.ok);
  assert.equal(started.value.kind, "callback");
  if (started.value.kind !== "callback") {
    return;
  }
  const authURL = new URL(started.value.url);
  const callback = new URL(authURL.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "code");
  callback.searchParams.set("state", "wrong");
  assert.equal((await started.value.complete(callback.toString())).ok, false);
  assert.equal(calls.length, 0);
  callback.searchParams.set("state", authURL.searchParams.get("state")!);
  const result = await started.value.complete(callback.toString());
  assert.ok(result.ok);
  assert.equal(result.value.credentials.project, "project");
  assert.equal(result.value.credentials.email, "a@example.test");
  assert.equal(result.value.provider, "antigravity");
  started.value.cancel();
});

test("Antigravity refresh preserves rotating credentials and rejects malformed state", async () => {
  const ctx = context((url, init) => {
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), "refresh");
    return Response.json({ access_token: "new-token", expires_in: 3600 });
  });
  const refreshed = await antigravity.checkAuth(state, ctx);
  assert.ok(refreshed.ok);
  assert.equal(refreshed.value.credentials.refreshToken, "refresh");
  assert.equal(refreshed.value.credentials.accessToken, "new-token");
  assert.equal(refreshed.value.authenticatedAt, state.authenticatedAt);
  assert.equal((await antigravity.checkAuth({ ...state, credentials: {} }, ctx)).ok, false);
  const account = await antigravity.getAccount(state, ctx);
  assert.ok(account.ok);
  assert.equal(account.value?.isFree, true);
});

test("Antigravity retains valid Retry-After hints on upstream errors", async (t) => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const date = new Date(now + 20_000).toUTCString();
  for (const [header, expected] of [
    [date, 20],
    ["15", 15],
    ["-1", undefined],
    ["", undefined],
  ] as const) {
    const fixture = context(() =>
      Response.json({}, { status: 429, headers: { "retry-after": header } }),
    );
    for (const result of [
      await antigravity.listModels(state, fixture),
      await antigravity.getQuota(state, fixture),
    ]) {
      assert.equal(result.ok, false);
      assert.equal(result.error.status, 429);
      assert.equal(result.error.retryAfterSeconds, expected);
    }
  }
});

test("Antigravity models use the live map and quota uses the quota summary", async () => {
  const ctx = context((url) => {
    if (url.endsWith(":retrieveUserQuotaSummary"))
      return Response.json({
        groups: [
          {
            displayName: "Gemini",
            buckets: [
              { window: "weekly", remainingFraction: 0, resetTime: "2026-10-17T00:00:00Z" },
            ],
          },
        ],
      });
    assert.ok(url.endsWith(":fetchAvailableModels"));
    return Response.json({ models: { "gemini-model": { displayName: "Gemini" } } });
  });
  const models = await antigravity.listModels(state, ctx);
  assert.ok(models.ok);
  assert.equal(models.value[0]?.id, "gemini-model");
  const quota = await antigravity.getQuota(state, ctx);
  assert.ok(quota.ok);
  assert.equal(quota.value.supported, true);
  assert.equal(quota.value.windows[0].remainingPercent, 0);
  assert.equal(quota.value.windows[0].durationSeconds, 604800);
});

test("Antigravity preserves exactly the summary groups and buckets without catalog expansion", async () => {
  let calls = 0;
  const result = await antigravity.getQuota(
    state,
    context((url, init) => {
      calls++;
      assert.ok(url.endsWith(":retrieveUserQuotaSummary"));
      assert.deepEqual(JSON.parse(String(init?.body)), { project: "project" });
      assert.equal(
        new Headers(init?.headers).get("user-agent"),
        "antigravity/hub/2.23.0 darwin/arm64",
      );
      // Current management-center groups/buckets schema. Extra groups are dynamic:
      // a shared Gemini group and an independently reported Argon group may coexist.
      return Response.json({
        groups: [
          {
            displayName: "Gemini Models",
            description: "Shared Gemini allowance",
            buckets: [
              {
                bucketId: "gemini-week",
                window: " WEEKLY ",
                displayName: "Weekly",
                remainingFraction: "100%",
              },
              {
                bucket_id: "gemini-five",
                window: "Five_Hour",
                display_name: "Five Hour",
                remaining_fraction: "0",
                reset_time: "2026-10-23T00:00:00Z",
              },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { bucketId: "other-week", window: "weekly", remainingFraction: 0.73 },
              { bucketId: "other-five", window: "5h", remainingFraction: 0.48 },
            ],
          },
          {
            displayName: "Gemini 4 Argon",
            buckets: [
              {
                bucketId: "argon-week",
                window: "weekly",
                remainingFraction: 1,
                description: "Argon weekly allowance",
              },
            ],
          },
          { displayName: "Invalid", buckets: [null, { remainingFraction: "unknown" }] },
        ],
        models: { "not-an-independent-quota": { quotaInfo: { remainingFraction: 1 } } },
      });
    }),
  );
  assert.ok(result.ok);
  assert.equal(calls, 1);
  assert.equal(result.value.windows.length, 5);
  assert.deepEqual(
    result.value.windows.map((value) => value.id),
    ["gemini-five", "gemini-week", "other-five", "other-week", "argon-week"],
  );
  assert.deepEqual(
    result.value.windows.map((value) => value.remainingPercent),
    [0, 100, 48, 73, 100],
  );
  assert.deepEqual(
    result.value.windows.map((value) => value.durationSeconds),
    [18000, 604800, 18000, 604800, 604800],
  );
  assert.deepEqual(result.value.windows[0].group, {
    id: "gemini-models",
    name: "Gemini Models",
    description: "Shared Gemini allowance",
  });
  assert.equal(result.value.windows[0].resetsAt, "2026-10-23T00:00:00.000Z");
  assert.equal(result.value.windows[4].description, "Argon weekly allowance");
  assert.ok(result.value.windows.every((value) => value.model === null));
});

test("Antigravity quota tries the next summary host when groups have no usable buckets", async () => {
  const urls: string[] = [];
  const result = await antigravity.getQuota(
    state,
    context((url) => {
      urls.push(url);
      if (urls.length === 1) return Response.json({ groups: [] });
      return Response.json({ groups: [{ buckets: [{ remainingFraction: "25%" }] }] });
    }),
  );
  assert.ok(result.ok);
  assert.deepEqual(urls, [
    "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  ]);
  assert.equal(result.value.windows.length, 1);
  assert.equal(result.value.windows[0].remainingPercent, 25);
  assert.equal(result.value.windows[0].id, "quota-group-1-bucket-1");
});

test("Antigravity quota distinguishes successful empty summaries from failed endpoints", async () => {
  for (const hadSuccess of [true, false]) {
    let calls = 0;
    const result = await antigravity.getQuota(
      state,
      context((url) => {
        assert.ok(url.endsWith(":retrieveUserQuotaSummary"));
        calls++;
        return hadSuccess && calls === 1
          ? Response.json({ groups: [] })
          : Response.json({}, { status: 503 });
      }),
    );
    assert.equal(calls, 2);
    if (hadSuccess) {
      assert.ok(result.ok);
      assert.deepEqual(result.value.windows, []);
      assert.equal(result.value.supported, true);
    } else {
      assert.ok(!result.ok);
      assert.equal(result.error.code, "provider-error");
      assert.equal(result.error.retryable, true);
    }
  }
});

test("Antigravity quota cancellation stops host fallback", async () => {
  const controller = new AbortController();
  let calls = 0;
  const ctx = context(() => {
    calls++;
    controller.abort();
    return Response.json({}, { status: 503 });
  });
  ctx.signal = controller.signal;
  const result = await antigravity.getQuota(state, ctx);
  assert.ok(!result.ok);
  assert.equal(result.error.code, "cancelled");
  assert.equal(calls, 1);
});

test("Antigravity wraps native Gemini requests and unwraps responses", async () => {
  const ctx = context((url, init) => {
    assert.ok(url.endsWith(":generateContent"));
    const body = JSON.parse(String(init?.body));
    assert.equal(body.project, "project");
    assert.equal(body.model, "gemini-model");
    assert.equal(body.requestType, "agent");
    assert.equal(body.request.model, undefined);
    assert.ok(body.request.contents);
    return Response.json({
      response: { candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }] },
    });
  });
  const response = await antigravity.execute(
    new Request("https://internal.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-model", messages: [{ role: "user", content: "Hi" }] }),
    }),
    state,
    ctx,
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.choices[0].message.content, "hello");
});

test("Antigravity onboards missing projects and does not expose provider error bodies", async () => {
  const ctx = context((url, init) => {
    if (url.includes("/token")) {
      return Response.json({ access_token: "token", refresh_token: "refresh", expires_in: 3600 });
    }
    if (url.includes("userinfo")) {
      return Response.json({ email: "a@example.test" });
    }
    if (url.endsWith(":loadCodeAssist")) {
      return Response.json({
        allowedTiers: [{ id: "paid-tier", isDefault: true }],
        paidTier: {
          id: "paid-tier",
          availableCredits: [
            {
              creditType: "GOOGLE_ONE_AI",
              creditAmount: "25000",
              minimumCreditAmountForUsage: "50",
            },
          ],
        },
      });
    }
    assert.ok(url.endsWith(":onboardUser"));
    assert.equal(JSON.parse(String(init?.body)).tier_id, "paid-tier");
    return Response.json({ done: true, response: { projectId: "onboarded-project" } });
  });
  const login = await antigravity.beginAuth(ctx);
  assert.ok(login.ok);
  assert.equal(login.value.kind, "callback");
  if (login.value.kind !== "callback") {
    return;
  }
  const url = new URL(login.value.url),
    callback = new URL(url.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", url.searchParams.get("state")!);
  callback.searchParams.set("code", "code");
  const completed = await login.value.complete(callback.toString());
  assert.ok(completed.ok);
  assert.equal(completed.value.credentials.project, "onboarded-project");
  assert.equal(completed.value.credentials.plan, "paid-tier");
  assert.equal(completed.value.credentials.credits, true);
  const failed = await antigravity.checkAuth(
    state,
    context(() => new Response("secret-token", { status: 401 })),
  );
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.error.code, "auth-required");
    assert.ok(!failed.error.message.includes("secret-token"));
  }
});

test("Antigravity preserves streaming envelopes for incremental translation", async () => {
  const ctx = context((url, init) => {
    assert.ok(url.endsWith(":streamGenerateContent?alt=sse"));
    assert.equal(JSON.parse(String(init?.body)).requestType, "agent");
    return new Response(
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}]}}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const response = await antigravity.execute(
    new Request("https://internal.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-model",
        stream: true,
        messages: [{ role: "user", content: "Hi" }],
      }),
    }),
    state,
    ctx,
  );
  const result = await response.text();
  assert.ok(result.includes('"content":"hello"'));
  assert.ok(result.includes("[DONE]"));
});

test("Antigravity collects a repeated tool call once for non-streaming Chat", async () => {
  const tool = { id: "fixture-call", name: "lookup", args: { x: 1 } };
  const frames = [
    { candidates: [{ content: { parts: [{ functionCall: tool }] } }] },
    {
      candidates: [
        {
          content: { parts: [{ functionCall: tool, thoughtSignature: "late-signature" }] },
          finishReason: "STOP",
        },
      ],
    },
  ];
  const response = await antigravity.execute(
    new Request("https://internal/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-opus-5-5",
        messages: [{ role: "user", content: "Use lookup." }],
      }),
    }),
    state,
    context((url) => {
      assert.ok(url.endsWith(":streamGenerateContent?alt=sse"));
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }),
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.choices[0].message.tool_calls, [
    {
      id: "fixture-call",
      type: "function",
      function: { name: "lookup", arguments: '{"x":1}' },
      thought_signature: "late-signature",
    },
  ]);
  assert.equal(body.choices[0].finish_reason, "tool_calls");
});

test("Antigravity rechecks completed onboarding once and preserves lookup failures", async () => {
  for (const outcome of ["project", "missing", "auth", "network"] as const) {
    let loads = 0;
    let onboards = 0;
    let firstLookup: RequestInit | undefined;
    const ctx = context((url, init) => {
      if (url.includes("/token")) {
        return Response.json({ access_token: "token", refresh_token: "refresh", expires_in: 3600 });
      }
      if (url.includes("userinfo")) {
        return Response.json({ email: "a@example.test" });
      }
      if (url.endsWith(":loadCodeAssist")) {
        assert.equal(url, "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
        if (++loads === 1) {
          firstLookup = init;
          return Response.json({});
        }
        assert.equal(init?.body, firstLookup?.body);
        assert.deepEqual(init?.headers, firstLookup?.headers);
        if (outcome === "network") throw new Error("private network details");
        if (outcome === "auth") return new Response("private auth details", { status: 403 });
        return Response.json(
          outcome === "project" ? { cloudaicompanionProject: { id: "recovered" } } : {},
        );
      }
      assert.ok(url.endsWith(":onboardUser"));
      onboards++;
      return Response.json({ done: true, response: {} });
    });
    const login = await antigravity.beginAuth(ctx);
    assert.ok(login.ok && login.value.kind === "callback");
    const url = new URL(login.value.url);
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("code", "code");
    const completed = await login.value.complete(callback.toString());
    assert.equal(loads, 2);
    assert.equal(onboards, 1);
    if (outcome === "project") {
      assert.ok(completed.ok);
      assert.equal(completed.value.credentials.project, "recovered");
    } else {
      assert.ok(!completed.ok);
      assert.equal(
        completed.error.code,
        outcome === "auth"
          ? "auth-required"
          : outcome === "network"
            ? "network-error"
            : "provider-error",
      );
      assert.equal(completed.error.retryable, outcome === "network");
      assert.ok(!completed.error.message.includes("private"));
      if (outcome === "missing") {
        assert.match(
          completed.error.message,
          /official Antigravity app.*same Google account.*fresh login/,
        );
      }
    }
  }
});

test("Antigravity cancellation stops pending onboarding without another lookup", async () => {
  const controller = new AbortController();
  let loads = 0;
  let onboards = 0;
  const ctx = context((url) => {
    if (url.includes("/token"))
      return Response.json({ access_token: "token", refresh_token: "refresh", expires_in: 3600 });
    if (url.includes("userinfo")) return Response.json({ email: "a@example.test" });
    if (url.endsWith(":loadCodeAssist")) {
      loads++;
      return Response.json({});
    }
    onboards++;
    controller.abort();
    return Response.json({ done: false });
  });
  ctx.signal = controller.signal;
  const login = await antigravity.beginAuth(ctx);
  assert.ok(login.ok && login.value.kind === "callback");
  const url = new URL(login.value.url);
  const callback = new URL(url.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", url.searchParams.get("state")!);
  callback.searchParams.set("code", "code");
  const completed = await login.value.complete(callback.toString());
  assert.ok(!completed.ok);
  assert.equal(completed.error.code, "cancelled");
  assert.equal(loads, 1);
  assert.equal(onboards, 1);
});

test("Antigravity quota preserves priority authorization errors across fallback hosts", async () => {
  let calls = 0;
  const result = await antigravity.getQuota(
    state,
    context(() => Response.json({}, { status: ++calls === 1 ? 403 : 503 })),
  );
  assert.ok(!result.ok);
  assert.equal(calls, 2);
  assert.equal(result.error.status, 403);
  assert.equal(result.error.code, "auth-required");
});

test("Antigravity onboarding has a 30-second per-request deadline without classifying timeout as caller cancellation", async () => {
  const deadline = new AbortController();
  let timeoutRequested = false;
  const timeout = mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 30_000);
    timeoutRequested = true;
    return deadline.signal;
  });
  let onboards = 0;
  const ctx = context(async (url, init) => {
    if (url.includes("/token"))
      return Response.json({ access_token: "token", refresh_token: "refresh", expires_in: 3600 });
    if (url.includes("userinfo")) return Response.json({ email: "a@example.test" });
    if (url.endsWith(":loadCodeAssist")) return Response.json({});
    onboards++;
    assert.ok(timeoutRequested);
    assert.ok(init?.signal);
    deadline.abort(new DOMException("deadline", "TimeoutError"));
    init.signal.throwIfAborted();
    return Response.json({ done: false });
  });
  try {
    const login = await antigravity.beginAuth(ctx);
    assert.ok(login.ok && login.value.kind === "callback");
    const authURL = new URL(login.value.url);
    const callback = new URL(authURL.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", authURL.searchParams.get("state")!);
    callback.searchParams.set("code", "code");
    const completed = await login.value.complete(callback.toString());
    assert.ok(!completed.ok);
    assert.equal(completed.error.code, "network-error");
    assert.equal(completed.error.retryable, true);
    assert.equal(ctx.signal.aborted, false);
    assert.equal(onboards, 1);
  } finally {
    timeout.mock.restore();
  }
});
