import assert from "node:assert/strict";
import test from "node:test";
import { executeAnthropic } from "../src/protocols/anthropic.js";
import { encodeSSE } from "../src/protocols/sse.js";
import { claudeResponse } from "../src/providers/claude/native.js";

for (const path of ["chat/completions", "responses"]) {
  test(`Anthropic ${path} completes at message_stop on a persistent connection`, async () => {
    const abort = new AbortController();
    let cancelled = false;
    const response = await executeAnthropic(
      new Request(`https://fixture.invalid/v1/${path}`, {
        method: "POST",
        signal: abort.signal,
        body: JSON.stringify({
          model: "fixture",
          ...(path === "responses"
            ? { input: "hi" }
            : {
                messages: [{ role: "user", content: "hi" }],
                stream_options: { include_usage: true },
              }),
          stream: true,
        }),
      }),
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const value of [
                { type: "message_start", message: { id: "m", usage: { input_tokens: 3 } } },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "Hi" },
                },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn" },
                  usage: { output_tokens: 7 },
                },
                { type: "message_stop" },
              ])
                controller.enqueue(encodeSSE(undefined, value));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const timeout = setTimeout(() => abort.abort(), 500);
    try {
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.equal(abort.signal.aborted, false, "completion must not wait for cancellation/EOF");
      assert.equal(cancelled, true, "terminal streams release their upstream reader");
      assert.match(text, /"output_tokens":7|"completion_tokens":7/);
      assert.match(text, path === "responses" ? /response.completed/ : /\[DONE\]/);
    } finally {
      clearTimeout(timeout);
      abort.abort();
    }
  });
}

test("Anthropic message_stop without a stop reason is an incomplete stream", async () => {
  const response = await executeAnthropic(
    new Request("https://fixture.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "fixture",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    }),
    async () =>
      new Response(Buffer.from(encodeSSE(undefined, { type: "message_stop" })), {
        headers: { "content-type": "text/event-stream" },
      }),
  );
  await assert.rejects(response.text(), /Upstream Anthropic stream ended before completion/);
});

test("Claude native streams reject incomplete terminals without committing continuity", async () => {
  for (const events of [
    [{ type: "message_stop" }],
    [{ type: "message_start", message: { id: "m", model: "fixture" } }, { type: "message_stop" }],
    [
      { type: "message_start", message: { id: "m" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ],
    [
      { type: "message_start", message: { id: " ", model: "fixture" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ],
  ]) {
    let committed = false;
    for (const stream of [false, true]) {
      const result = claudeResponse(
        new Response(
          Buffer.concat(events.map((value) => Buffer.from(encodeSSE(undefined, value)))),
          {
            headers: { "content-type": "text/event-stream" },
          },
        ),
        {
          status: 200,
          body: new Uint8Array(),
          stream: true,
          complete() {
            committed = true;
          },
        },
        stream,
        new AbortController().signal,
      );
      await assert.rejects(async () => (await result).text(), /Invalid upstream Anthropic/);
      assert.equal(committed, false);
    }
  }
});

test("Claude native valid terminals commit continuity once and release the connection", async () => {
  let cancelled = false;
  const commits: string[][] = [];
  const response = await claudeResponse(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const value of [
            { type: "message_start", message: { id: "m", model: "fixture" } },
            { type: "message_delta", delta: { stop_reason: "end_turn" } },
            { type: "message_stop" },
            { type: "message_stop" },
          ])
            controller.enqueue(encodeSSE(undefined, value));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "content-type": "text/event-stream", "request-id": "request" } },
    ),
    {
      status: 200,
      body: new Uint8Array(),
      stream: true,
      complete(...args) {
        commits.push(args);
      },
    },
    true,
    AbortSignal.timeout(500),
  );
  await response.text();
  assert.deepEqual(commits, [["m", "request"]]);
  assert.equal(cancelled, true);
});

test("Anthropic fallback preserves context-window exhaustion as a terminal length limit", async () => {
  for (const path of ["chat/completions", "responses"]) {
    for (const stream of [false, true]) {
      const message = {
        id: "m",
        model: "fixture",
        role: "assistant",
        content: [{ type: "text", text: "partial" }],
        stop_reason: "model_context_window_exceeded",
      };
      const response = await executeAnthropic(
        new Request(`https://fixture.invalid/v1/${path}`, {
          method: "POST",
          body: JSON.stringify({
            model: "fixture",
            stream,
            ...(path === "responses"
              ? { input: "hi" }
              : { messages: [{ role: "user", content: "hi" }] }),
          }),
        }),
        async () =>
          stream
            ? new Response(
                Buffer.concat(
                  [
                    { type: "message_start", message: { ...message, stop_reason: null } },
                    { type: "message_delta", delta: { stop_reason: message.stop_reason } },
                    { type: "message_stop" },
                  ].map((value) => Buffer.from(encodeSSE(undefined, value))),
                ),
                {
                  headers: { "content-type": "text/event-stream" },
                },
              )
            : Response.json(message),
      );
      assert.equal(response.status, 200);
      const wire = await response.text();
      assert.match(
        wire,
        path === "responses" ? /"reason":"max_output_tokens"/ : /"finish_reason":"length"/,
      );
      assert.doesNotMatch(wire, /"error":\s*\{/);
    }
  }
});
