import test from "node:test";
import { executeResponses } from "../src/protocols/responses.js";
import assert from "node:assert/strict";
import { ProviderSession } from "../src/index.js";
import { generateKeyPairSync } from "node:crypto";

test("Claude native Responses retains safe text continuation after upstream truncation", async () => {
  let calls = 0;
  const owner = new ProviderSession({
    replay: false,
    state: JSON.stringify({
      version: 1,
      provider: "claude",
      authenticatedAt: null,
      credentials: { apiKey: "fixture" },
    }),
    fetch: async (input, init) => {
      if (new Request(input, init).method === "GET") return Response.json({ data: [], models: [] });
      calls++;
      const frames = [
        {
          type: "message_start",
          message: { id: `m${calls}`, role: "assistant", content: [], usage: { input_tokens: 1 } },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: calls === 1 ? "Hel" : "lo" },
        },
        ...(calls > 1
          ? [
              { type: "content_block_stop", index: 0 },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 1 },
              },
              { type: "message_stop" },
            ]
          : []),
      ];
      return new Response(frames.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  try {
    const ready = await owner.createSDK({ timeout: 4000, maxRetries: 0, streamRetries: 1 });
    assert.ok(ready.ok);
    const final = await ready.value.responses
      .stream({ model: "claude-sonnet-4-6", input: "hi" })
      .finalResponse();
    assert.equal(final.output_text, "Hello");
    assert.equal(calls, 2);
  } finally {
    await owner.close();
  }
});

test("new native Responses routing rejects non-object payloads before dispatch", async () => {
  for (const provider of ["claude", "kimi", "kimi-ai"] as const) {
    let calls = 0;
    const owner = new ProviderSession({
      replay: false,
      state: JSON.stringify({
        version: 1,
        provider,
        authenticatedAt: null,
        credentials: { apiKey: "fixture" },
      }),
      fetch: async (input, init) => {
        if (new Request(input, init).method === "GET")
          return Response.json({ models: [], data: [] });
        calls++;
        throw new Error("Invalid input reached upstream");
      },
    });
    try {
      const ready = await owner.createSDK({ maxRetries: 0 });
      assert.ok(ready.ok);
      await assert.rejects(ready.value.post("/responses", { body: [] }), { status: 400 });
      assert.equal(calls, 0);
    } finally {
      await owner.close();
    }
  }
});

test("parallel calls without indexes remain separate through Responses translation", async () => {
  const response = await executeResponses(
    new Request("https://fixture.invalid/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "fixture", input: "hi", stream: true }),
    }),
    async () =>
      new Response(
        [
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { id: "a", function: { name: "first", arguments: '{"x":' } },
                    { id: "b", function: { name: "second", arguments: '{"y":' } },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { function: { arguments: "1}" } },
                    { function: { arguments: "2}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ]
          .map((value) => `data: ${JSON.stringify(value)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const frames = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
  const output = frames.find((frame) => frame.type === "response.completed").response.output;
  assert.deepEqual(
    output.map((item: any) => [item.call_id, item.name, JSON.parse(item.arguments)]),
    [
      ["a", "first", { x: 1 }],
      ["b", "second", { y: 2 }],
    ],
  );
});
test("latest upstream: Kimi compaction and Vertex OpenAPI SDK routes", async () => {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    format: "pem",
    type: "pkcs8",
  });
  for (const provider of ["kimi", "kimi-ai"])
    for (const stream of [false, true]) {
      let calls = 0;
      let seen: any;
      const s = new ProviderSession({
        replay: false,
        state: JSON.stringify({
          version: 1,
          provider,
          authenticatedAt: null,
          credentials: { apiKey: "fixture", deviceID: "sdk-fixture" },
        }),
        fetch: async (i, n) => {
          const req = new Request(i, n);
          if (req.method === "GET") return Response.json({ data: [], models: [] });
          calls++;
          seen = { url: req.url, body: await req.json() };
          return Response.json({
            id: "summary",
            object: "response",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "summary of history" }],
              },
            ],
          });
        },
      });
      try {
        const ready = await s.createSDK({ timeout: 3000, maxRetries: 0, streamRetries: 0 });
        assert.ok(ready.ok, ready.ok ? undefined : JSON.stringify(ready.error));
        let out: any = await ready.value.responses.create({
          model: "kimi-k2.8",
          input: [{ role: "user", content: "history" }, { type: "compaction_trigger" }],
          stream,
        });
        if (stream) {
          let final: any;
          for await (const e of out) if (e.type === "response.completed") final = e.response;
          out = final;
        }
        assert.equal(calls, 1);
        assert.match(
          seen.url,
          new RegExp(provider === "kimi-ai" ? "api\\.kimi\\.ai" : "api\\.kimi\\.com"),
        );
        assert.ok(!seen.body.input.some((i: any) => i.type === "compaction_trigger"));
        assert.equal(seen.body.stream, false);
        assert.equal(out.output[0].type, "compaction");
        assert.match(out.output[0].encrypted_content, /^cpa-ag-compact-v1:/);
      } finally {
        await s.close();
      }
    }
  for (const endpoint of ["chat", "responses"])
    for (const stream of [false, true]) {
      let seen: any;
      const credentials = {
        clientEmail: "sdk@example.test",
        privateKey: key,
        project: "project-123",
        location: "us-central1",
        accessToken: "fixture-access",
        expiresAt: Date.now() + 3600000,
      };
      const s = new ProviderSession({
        replay: false,
        state: JSON.stringify({
          version: 1,
          provider: "vertex",
          authenticatedAt: null,
          credentials,
        }),
        fetch: async (i, n) => {
          const req = new Request(i, n);
          seen = { url: req.url, body: await req.json(), headers: req.headers };
          const chunk = {
            id: "chat",
            object: "chat.completion.chunk",
            model: "meta/llama-4",
            choices: [
              { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" },
            ],
          };
          if (!seen.body.stream)
            return Response.json({
              ...chunk,
              choices: [
                { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
              ],
            });
          return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      try {
        const ready = await s.createSDK({ timeout: 3000, maxRetries: 0, streamRetries: 0 });
        assert.ok(ready.ok, ready.ok ? undefined : JSON.stringify(ready.error));
        const input: any = {
          model: "publishers/meta/models/llama-4",
          stream,
          ...(endpoint === "chat"
            ? { messages: [{ role: "user", content: "hi" }] }
            : { input: "hi" }),
        };
        const out: any = await (endpoint === "chat"
          ? ready.value.chat.completions.create(input)
          : ready.value.responses.create(input));
        if (stream)
          for await (const e of out) {
          }
        assert.match(
          seen.url,
          /us-central1-aiplatform.googleapis.com\/v1\/projects\/project-123\/locations\/us-central1\/endpoints\/openapi\/chat\/completions$/,
        );
        assert.equal(seen.body.model, "meta/llama-4");
        assert.equal(seen.headers.get("authorization"), "Bearer fixture-access");
        assert.equal(seen.body.stream, stream);
      } finally {
        await s.close();
      }
    }
});

test("latest upstream: Claude Responses terminal stop reasons without HTTP EOF", async () => {
  for (const reason of [
    "end_turn",
    "refusal",
    "sensitive",
    "pause_turn",
    "model_context_window_exceeded",
  ])
    for (const stream of [false, true]) {
      let calls = 0;
      const s = new ProviderSession({
        replay: false,
        state: JSON.stringify({
          version: 1,
          provider: "claude",
          authenticatedAt: null,
          credentials: { apiKey: "fixture" },
        }),
        fetch: async (i, n) => {
          const r = new Request(i, n);
          if (r.method === "GET") return Response.json({ data: [], models: [] });
          calls++;
          const wire = await r.json();
          const message = {
            id: "msg",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "ok" }],
            stop_reason: reason,
            usage: { input_tokens: 2, output_tokens: 1 },
          };
          if (!wire.stream) return Response.json(message);
          return new Response(
            new ReadableStream({
              start(c) {
                for (const v of [
                  {
                    type: "message_start",
                    message: { ...message, content: [], stop_reason: null },
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "ok" },
                  },
                  { type: "content_block_stop", index: 0 },
                  {
                    type: "message_delta",
                    delta: { stop_reason: reason },
                    usage: { output_tokens: 1 },
                  },
                  { type: "message_stop" },
                ])
                  c.enqueue(Buffer.from("data: " + JSON.stringify(v) + "\n\n"));
              },
              cancel() {},
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      try {
        const ready = await s.createSDK({
          timeout: 2000,
          maxRetries: 0,
          streamRetries: 3,
        });
        assert.ok(ready.ok);
        const sdk = ready.value;
        try {
          let out: any = await sdk.responses.create({
            model: "claude-sonnet-4-6",
            input: "hi",
            stream,
          });
          if (stream) {
            let final: any;
            for await (const e of out) {
              if (e.type === "response.failed") final = e.response;
              if (["response.completed", "response.incomplete"].includes(e.type))
                final = e.response;
            }
            out = final;
          }
          if (reason === "pause_turn") assert.equal(out.end_turn, false);
          if (reason === "refusal") assert.equal(out.status, "incomplete");
          if (reason === "model_context_window_exceeded") assert.equal(out.status, "failed");
        } catch (e: any) {
          if (reason !== "model_context_window_exceeded") throw e;
          assert.match(e.message, /context window|context_length/);
        }
        assert.equal(calls, 1);
      } finally {
        await s.close();
      }
    }
});
