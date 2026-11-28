import test from "node:test";
import assert from "node:assert/strict";
import { ProviderSession } from "../src/index.js";
import { encodeState } from "../src/state.js";
import type { Provider } from "../src/types.js";
import type { CredentialState } from "../src/providers/contract.js";

const input = {
  model: "fixture",
  messages: [{ role: "user" as const, content: "Translate" }],
  stream: true as const,
};
const sse = (events: unknown[]) =>
  new Response(events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const chunk = (content: string, finish_reason: string | null = null, id = "first") => ({
  id,
  created: 1,
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta: { content }, finish_reason }],
});
function session(provider: Provider, fetch: typeof globalThis.fetch) {
  const state: CredentialState = {
    provider,
    authenticatedAt: null,
    credentials: {
      apiKey: "fixture",
      access_token: "fixture",
      accessToken: "fixture",
      project: "project",
      location: "global",
      baseURL: provider === "meta" ? "https://api.meta.ai/v1" : "https://fixture.example/v1",
      expiresAt:
        provider === "antigravity"
          ? new Date(Date.now() + 3600000).toISOString()
          : Date.now() + 3600000,
    },
  };
  return new ProviderSession({
    state: encodeState(state),
    fetch: async (url, init) =>
      init?.body
        ? fetch(url, { ...init, body: await new Response(init.body).text() })
        : Response.json({ data: [], models: [] }),
  });
}
async function client(owner: ProviderSession, options = {}) {
  const result = await owner.createSDK(options);
  return result;
}

for (const provider of [
  "antigravity",
  "gemini",
  "gemini-interactions",
  "vertex",
  "claude",
  "codex",
  "xai",
  "meta",
  "kimi",
  "kimi-ai",
  "openai-compatibility",
] as const) {
  test(`${provider}: existing SDK streaming calls continue partial output automatically`, async () => {
    const bodies: Record<string, any>[] = [];
    const owner = session(provider, async (url, init) => {
      if (!init?.body) return Response.json({ data: [], models: [] });
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const retry = bodies.length > 1,
        text = retry ? "lo" : "Hel";
      if (provider === "gemini-interactions") {
        if (retry) assert.equal(body.input[1].content[0].text, "Hel");
        return sse([
          { event_type: "interaction.created", interaction: { id: "i" } },
          { event_type: "step.delta", delta: { text } },
          ...(retry ? [{ event_type: "interaction.completed" }] : []),
        ]);
      }
      if (["antigravity", "gemini", "vertex"].includes(provider)) {
        const native = provider === "antigravity" ? body.request : body;
        if (retry) assert.equal(native.contents[1].parts[0].text, "Hel");
        return sse([
          {
            candidates: [
              { content: { parts: [{ text }] }, ...(retry ? { finishReason: "STOP" } : {}) },
            ],
          },
        ]);
      }
      if (provider === "claude") {
        if (retry) assert.equal(body.messages[1].content[0].text, "Hel");
        return sse([
          { type: "message_start", message: { id: "m", model: "fixture", usage: {} } },
          { type: "content_block_delta", delta: { type: "text_delta", text } },
          ...(retry
            ? [
                { type: "message_delta", delta: { stop_reason: "end_turn" } },
                { type: "message_stop" },
              ]
            : []),
        ]);
      }
      if (["codex", "xai", "meta"].includes(provider)) {
        if (retry) assert.equal(body.input[1].content[0].text, "Hel");
        return sse([
          { type: "response.created", response: { id: retry ? "retry" : "first", created_at: 1 } },
          { type: "response.output_text.delta", delta: text },
          ...(retry
            ? [{ type: "response.completed", response: { id: "retry", created_at: 2, output: [] } }]
            : []),
        ]);
      }
      if (retry) assert.equal(body.messages[1].content, "Hel");
      return sse([chunk(text, retry ? "stop" : null, retry ? "retry" : "first")]);
    });
    try {
      const sdk = await client(owner);
      let text = "";
      const ids = new Set<string>();
      for await (const part of await sdk.chat.completions.create(input)) {
        text += part.choices[0]?.delta.content ?? "";
        ids.add(part.id);
      }
      assert.equal(text, "Hello");
      assert.equal(bodies.length, 2);
      assert.equal(ids.size, 1);
      assert.equal(owner.getStats().requestsSent, 2);
    } finally {
      await owner.close();
    }
  });
}

test("built-in stream retry budget is bounded, and zero disables it", async () => {
  for (const retries of [0, 1, undefined]) {
    let calls = 0;
    const owner = session("openai-compatibility", async () => {
      calls++;
      return sse([chunk("partial")]);
    });
    try {
      const sdk = await client(owner, { streamRetries: retries, maxRetries: 0 });
      let text = "";
      try {
        for await (const part of await sdk.chat.completions.create(input))
          text += part.choices[0]?.delta.content ?? "";
      } catch (error) {
        assert.match(String(error), /ended before completion/);
      }
      assert.equal(calls, (retries ?? 3) + 1);
      assert.equal(text, "partial".repeat((retries ?? 3) + 1));
      if (retries) await assert.rejects(owner.createSDK({ streamRetries: -1 }));
    } finally {
      await owner.close();
    }
  }
});

test("normal stop, token limits and safety stops are not retried", async () => {
  for (const reason of ["stop", "length", "content_filter"]) {
    let calls = 0;
    const owner = session("openai-compatibility", async () => {
      calls++;
      return sse([chunk("text", reason)]);
    });
    try {
      const sdk = await client(owner);
      for await (const _ of await sdk.chat.completions.create(input)) {
      }
      assert.equal(calls, 1);
    } finally {
      await owner.close();
    }
  }
});

test("tool streams, structured output, invalid JSON and explicit provider errors are not replayed", async () => {
  for (const body of [
    input,
    { ...input, tools: [{ type: "function" as const, function: { name: "action" } }] },
    { ...input, response_format: { type: "json_object" as const } },
  ]) {
    let calls = 0;
    const owner = session("openai-compatibility", async () => {
      calls++;
      return sse([{ error: { message: "blocked", code: "content_filter" } }]);
    });
    try {
      const sdk = await client(owner);
      await assert.rejects(async () => {
        for await (const _ of await sdk.chat.completions.create(body)) {
        }
      }, /blocked/);
      assert.equal(calls, 1);
    } finally {
      await owner.close();
    }
  }
});

test("audio is preserved, transient retry HTTP failures use the same budget, ids stay stable", async () => {
  const audio = {
    ...input,
    messages: [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "Translate" },
          { type: "input_audio" as const, input_audio: { data: "YQ==", format: "wav" as const } },
        ],
      },
    ],
  };
  let calls = 0;
  const owner = session("openai-compatibility", async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.messages[0], audio.messages[0]);
    if (calls === 1) assert.equal(new Headers(init?.headers).get("idempotency-key"), "original");
    else assert.equal(new Headers(init?.headers).get("idempotency-key"), null);
    if (calls === 2) return Response.json({ error: { message: "unavailable" } }, { status: 503 });
    return sse([chunk(calls === 1 ? "Hel" : "lo", calls === 3 ? "stop" : null, String(calls))]);
  });
  try {
    const sdk = await client(owner);
    let text = "";
    for await (const part of await sdk.chat.completions.create(audio, {
      headers: { "idempotency-key": "original" },
    }))
      text += part.choices[0]?.delta.content ?? "";
    assert.equal(text, "Hello");
    assert.equal(calls, 3);
  } finally {
    await owner.close();
  }
});

test("closing the session or caller abort during recovery prevents another upstream call", async () => {
  for (const closeSession of [false, true]) {
    let calls = 0;
    const controller = new AbortController();
    const owner = session("openai-compatibility", async () => {
      calls++;
      return sse([chunk("partial")]);
    });
    try {
      const sdk = await client(owner);
      const output = await sdk.chat.completions.create(input, { signal: controller.signal });
      for await (const part of output) {
        assert.equal(part.choices[0]?.delta.content, "partial");
        if (closeSession) await owner.close();
        else controller.abort();
      }
      assert.equal(calls, 1);
    } finally {
      await owner.close();
    }
  }
});

for (const provider of ["openai-compatibility", "antigravity"] as const) {
  test(`${provider}: Responses streaming recovers into one consistent event timeline`, async () => {
    let calls = 0;
    const owner = session(provider, async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      const retry = calls > 1,
        text = retry ? "lo" : "Hel";
      if (provider === "antigravity") {
        if (retry) assert.equal(body.request.contents[1].parts[0].text, "Hel");
        return sse([
          {
            candidates: [
              { content: { parts: [{ text }] }, ...(retry ? { finishReason: "STOP" } : {}) },
            ],
          },
        ]);
      }
      if (retry) assert.equal(body.input[1].content[0].text, "Hel");
      const item = {
        id: "message",
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      };
      return sse([
        {
          type: "response.created",
          response: { id: retry ? "retry" : "first", created_at: 1, output: [] },
        },
        {
          type: "response.in_progress",
          response: { id: retry ? "retry" : "first", created_at: 1, output: [] },
        },
        { type: "response.output_item.added", output_index: 0, item },
        {
          type: "response.content_part.added",
          item_id: "message",
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        },
        {
          type: "response.output_text.delta",
          item_id: "message",
          output_index: 0,
          content_index: 0,
          delta: text,
        },
        ...(retry
          ? [
              {
                type: "response.output_item.done",
                output_index: 0,
                item: {
                  ...item,
                  status: "completed",
                  content: [{ type: "output_text", text, annotations: [] }],
                },
              },
              {
                type: "response.completed",
                response: {
                  id: "retry",
                  created_at: 1,
                  output: [
                    {
                      ...item,
                      status: "completed",
                      content: [{ type: "output_text", text, annotations: [] }],
                    },
                  ],
                },
              },
            ]
          : []),
      ]);
    });
    try {
      const sdk = await client(owner);
      const output = sdk.responses.stream({ model: "fixture", input: "Translate" });
      const response = await output.finalResponse();
      assert.equal(response.output_text, "Hello");
      if (provider === "openai-compatibility") assert.equal(response.id, "retry");
      assert.equal(calls, 2);
      assert.equal(new Set(response.output.map((item) => item.id)).size, response.output.length);
    } finally {
      await owner.close();
    }
  });
}

test("ending the iterator aborts the owned upstream without continuing", async () => {
  let calls = 0,
    cancelled = false;
  const owner = session("openai-compatibility", async (_url, init) => {
    calls++;
    init?.signal?.addEventListener("abort", () => {
      cancelled = true;
    });
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(chunk("partial"))}\n\n`),
          );
          init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const sdk = await client(owner);
    for await (const part of await sdk.chat.completions.create(input)) {
      assert.equal(part.choices[0]?.delta.content, "partial");
      break;
    }
    assert.equal(calls, 1);
    assert.equal(cancelled, true);
  } finally {
    await owner.close();
  }
});

test("Devin native trailer truncation triggers automatic SDK continuation", async () => {
  let calls = 0;
  const owner = new ProviderSession({
    state: encodeState({
      provider: "devin",
      authenticatedAt: null,
      credentials: { sessionToken: "fixture" },
    }),
    fetch: async (url) => {
      if (String(url).endsWith("/GetUserStatus")) return new Response(new Uint8Array([10, 0]));
      calls++;
      const text = calls === 1 ? "Hel" : "lo";
      const bytes = new TextEncoder().encode(text);
      const payload = new Uint8Array([26, bytes.length, ...bytes]);
      return new Response(
        new Uint8Array([
          0,
          0,
          0,
          0,
          payload.length,
          ...payload,
          ...(calls > 1 ? [2, 0, 0, 0, 2, 123, 125] : []),
        ]),
      );
    },
  });
  try {
    const sdk = await client(owner);
    let text = "";
    for await (const part of await sdk.chat.completions.create({ ...input, model: "swe-2" }))
      text += part.choices[0]?.delta.content ?? "";
    assert.equal(text, "Hello");
    assert.equal(calls, 2);
  } finally {
    await owner.close();
  }
});

test("an explicit OpenAI DONE marker is completion without a finish_reason", async () => {
  let calls = 0;
  const owner = session("openai-compatibility", async () => {
    calls++;
    return new Response(`data: ${JSON.stringify(chunk("done"))}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  try {
    const sdk = await client(owner);
    let text = "";
    for await (const part of await sdk.chat.completions.create(input))
      text += part.choices[0]?.delta.content ?? "";
    assert.equal(text, "done");
    assert.equal(calls, 1);
  } finally {
    await owner.close();
  }
});

test("a rate-limited stream continuation preserves the wait hint and ends recovery", async () => {
  let calls = 0;
  const owner = session("openai-compatibility", async () => {
    if (++calls === 1) return sse([chunk("partial")]);
    return new Response(new ReadableStream(), {
      status: 429,
      headers: { "retry-after": "120" },
    });
  });
  try {
    const sdk = await client(owner);
    await assert.rejects(
      async () => {
        for await (const _ of await sdk.chat.completions.create(input)) {
          /* drain */
        }
      },
      (error: unknown) =>
        error instanceof Error &&
        "status" in error &&
        error.status === 429 &&
        "headers" in error &&
        error.headers instanceof Headers &&
        error.headers.get("retry-after") === "120" &&
        error.message.includes("Stream continuation was rate limited"),
    );
    assert.equal(calls, 2);
  } finally {
    await owner.close();
  }
});
