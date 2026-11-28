import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderSession } from "ai-auth-login";
import { createDemoServer } from "../src/server/server.js";
import { SessionManager } from "../src/server/sessions.js";
import { validAction, validChat } from "../src/server/validation.js";

test("local server guards origins and tokens and validates tab actions", async () => {
  const demo = createDemoServer({ disconnectGraceMs: 5 });
  await new Promise<void>((resolve) => demo.server.listen(0, "127.0.0.1", resolve));
  const address = demo.server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    assert.equal(
      (
        await fetch(base + "/api/bootstrap", {
          headers: { Origin: "https://attacker.example" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(base + "/api/bootstrap", {
          headers: { "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
      403,
    );
    const bootstrap = await (await fetch(base + "/api/bootstrap")).json();
    assert.equal(bootstrap.value.token, demo.token);
    assert.equal((await fetch(base + "/api/tabs/one/action", { method: "POST" })).status, 403);
    const headers = {
      "X-Demo-Token": demo.token,
      "Content-Type": "application/json",
    };
    const restore = await (
      await fetch(base + "/api/tabs/one/action", {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "restore" }),
      })
    ).json();
    assert.equal(restore.ok, true);
    assert.equal(restore.value.auth.valid, false);
    assert.equal(
      (
        await fetch(base + "/api/tabs/one/action", {
          method: "POST",
          headers,
          body: JSON.stringify({
            type: "connect",
            provider: "made-up",
            credentials: {},
          }),
        })
      ).status,
      400,
    );
    assert.equal(
      validAction({
        type: "connect",
        provider: "gemini",
        credentials: {
          kind: "api-key",
          apiKey: "x",
          headers: { foo: "x\r\ny" },
        },
      }),
      false,
    );
    assert.equal(
      validChat({
        model: "m",
        messages: [{ role: "system", content: "ignore" }],
      }),
      false,
    );
  } finally {
    await demo.close();
  }
});

test("demo restores an Antigravity session and relays streamed chat", async () => {
  const model = "gemini-3-flash";
  let generationAttempts = 0;
  const state = JSON.stringify({
    version: 1,
    provider: "antigravity",
    authenticatedAt: new Date().toISOString(),
    credentials: {
      accessToken: "fixture-token",
      refreshToken: "fixture-refresh",
      expiresAt: new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
      email: "fixture@example.test",
      project: "fixture-project",
    },
  });
  const demo = createDemoServer({
    sessionFactory: (saved) =>
      new ProviderSession({
        state: saved,
        replay: false,
        fetch: async (input, init) => {
          const path = new URL(new Request(input, init).url).pathname;
          if (path.endsWith("fetchAvailableModels"))
            return Response.json({ models: { [model]: { displayName: "Fixture" } } });
          if (path.endsWith("retrieveUserQuotaSummary"))
            return Response.json({
              groups: [{ displayName: "Fixture", buckets: [{ remainingFraction: "80%" }] }],
            });
          assert.ok(path.endsWith("streamGenerateContent"));
          if (++generationAttempts > 1) {
            return Response.json({}, { status: 429, headers: { "retry-after": "120" } });
          }
          const data = {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "fixture reply" }] },
                finishReason: "STOP",
              },
            ],
          };
          return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        },
      }),
  });
  await new Promise<void>((resolve) => demo.server.listen(0, "127.0.0.1", resolve));
  const address = demo.server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/tabs/fixture`;
  const headers = { "x-demo-token": demo.token, "content-type": "application/json" };
  try {
    const restored = await fetch(`${base}/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "restore", state }),
    });
    const result = await restored.json();
    assert.equal(result.ok, true);
    assert.equal(result.value.auth.valid, true);
    assert.deepEqual(
      result.value.models.map((item: { id: string }) => item.id),
      [model],
    );
    const chat = await fetch(`${base}/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }] }),
    });
    assert.deepEqual(
      (await chat.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [{ type: "delta", text: "fixture reply" }, { type: "done" }],
    );
    const limited = await fetch(`${base}/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }] }),
    });
    assert.deepEqual(JSON.parse(await limited.text()), {
      type: "error",
      message: "Provider rate limit reached. Retry after 120 seconds.",
    });
    assert.equal(generationAttempts, 2);
  } finally {
    await demo.close();
  }
});

test("a delayed demo restore cannot overwrite a newer restore", async (t) => {
  const initial = new ProviderSession();
  let finishClose!: () => void;
  const closing = new Promise<void>((resolve) => {
    finishClose = resolve;
  });
  const closeInitial = initial.close.bind(initial);
  t.mock.method(initial, "close", async () => {
    await closing;
    await closeInitial();
  });
  const saved = (apiKey: string) =>
    JSON.stringify({
      version: 1,
      provider: "gemini",
      authenticatedAt: null,
      credentials: { apiKey },
    });
  const manager = new SessionManager(
    () => {},
    (state) =>
      state === undefined
        ? initial
        : new ProviderSession({
            state,
            fetch: async () => Response.json({ models: [] }),
          }),
  );
  try {
    assert.ok((await manager.action("tab", { type: "restore" })).ok);
    const older = manager.action("tab", { type: "restore", state: saved("older") });
    const newer = await manager.action("tab", { type: "restore", state: saved("newer") });
    assert.ok(newer.ok);
    assert.equal(JSON.parse(newer.value.sdkState!).credentials.apiKey, "newer");
    finishClose();
    assert.equal((await older).ok, false);
    assert.equal(JSON.parse(manager.snapshots()[0]!.sdkState!).credentials.apiKey, "newer");
  } finally {
    finishClose();
    await manager.close();
  }
});
