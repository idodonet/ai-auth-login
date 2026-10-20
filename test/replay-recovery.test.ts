import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderSession } from "../src/session.js";
import { ConversationReplay } from "../src/replay.js";
import { ResponsesRecovery } from "../src/protocols/responses-recovery.js";
import type { CredentialState } from "../src/providers/contract.js";

for (const provider of ["codex", "xai"] as const) {
  test(`${provider}: decoder failures retain their cause and do not trigger stream continuation`, async () => {
    let calls = 0;
    const session = new ProviderSession({
      replay: false,
      state: JSON.stringify({
        version: 1,
        provider,
        authenticatedAt: null,
        credentials: { apiKey: "fixture" },
      }),
      fetch: async (input, init) => {
        if (new Request(input, init).method === "GET")
          return Response.json({ data: [], models: [] });
        calls++;
        return new Response(
          new ReadableStream({
            start(controller) {
              setTimeout(() => controller.error(new SyntaxError("fixture decoder error")), 5);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const ready = await session.createSDK({ timeout: 4000, maxRetries: 0, streamRetries: 1 });
      assert.ok(ready.ok);
      await assert.rejects(async () => {
        for await (const _ of await ready.value.responses.create({
          model: "fixture",
          input: "hi",
          stream: true,
        })) {
          // Drain the SDK stream to observe the original failure.
        }
      }, /fixture decoder error/);
      assert.equal(calls, 1);
    } finally {
      await session.close();
    }
  });

  test(`${provider}: JSON fallback accepts only terminal successful Responses statuses`, async () => {
    for (const status of ["failed", "cancelled", "in_progress", "queued", undefined]) {
      for (const stream of [false, true] as const) {
        let calls = 0;
        const session = new ProviderSession({
          replay: false,
          state: JSON.stringify({
            version: 1,
            provider,
            authenticatedAt: null,
            credentials: { apiKey: "fixture" },
          }),
          fetch: async (input, init) => {
            if (new Request(input, init).method === "GET")
              return Response.json({ data: [], models: [] });
            calls++;
            return Response.json({ id: "invalid", status, output: [] });
          },
        });
        try {
          const ready = await session.createSDK({ timeout: 3000, maxRetries: 0 });
          assert.ok(ready.ok);
          await assert.rejects(
            ready.value.responses.create({ model: "fixture", input: "hi", stream }),
            { status: 502 },
          );
          assert.equal(calls, 1);
        } finally {
          await session.close();
        }
      }
    }
  });
}

test("replay excludes malformed and duplicate Responses tool calls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ai-auth-invalid-replay-"));
  const store = new ConversationReplay({ directory });
  const state: CredentialState = {
    provider: "codex",
    authenticatedAt: null,
    credentials: { apiKey: "fixture" },
  };
  const call = { type: "function_call", call_id: "call", name: "f", arguments: "{}" };
  try {
    for (const output of [
      [{ ...call, arguments: '{"broken":' }],
      [call, { ...call }],
      [{ ...call, status: "in_progress" }],
    ]) {
      for (const stream of [false, true]) {
        const prepared = await store.prepare(
          new Request("https://fixture.invalid/v1/responses", {
            method: "POST",
            body: JSON.stringify({ model: "fixture", input: "hi", stream }),
          }),
          state,
          "thread",
        );
        const value = { id: "invalid", status: "completed", output };
        await (
          await prepared.capture(
            stream
              ? new Response(
                  `data: ${JSON.stringify({ type: "response.completed", response: value })}\n\n`,
                  { headers: { "content-type": "text/event-stream" } },
                )
              : Response.json(value),
          )
        ).text();
        assert.deepEqual(await readdir(directory), []);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("recovery never promotes interrupted opaque reasoning into completed replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ai-auth-recovered-replay-"));
  try {
    for (const status of ["in_progress", undefined]) {
      const timeline = new ResponsesRecovery();
      timeline.accept(
        {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "reason",
            type: "reasoning",
            status,
            encrypted_content: "unfinished-state",
            summary: [],
          },
        },
        false,
      );
      const closed = [...timeline.continue()];
      assert.equal(closed[0].item.status, "incomplete");
      assert.equal(closed[0].item.encrypted_content, undefined);
      const message = {
        type: "message",
        id: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "answer" }],
      };
      const final = timeline.accept(
        {
          type: "response.completed",
          response: { id: "recovered", status: "completed", output: [message] },
        },
        true,
      )!;
      const state: CredentialState = {
        provider: "codex",
        authenticatedAt: null,
        credentials: { apiKey: "fixture" },
      };
      const store = new ConversationReplay({ directory });
      const request = (body: object) =>
        new Request("https://fixture.invalid/v1/responses", {
          method: "POST",
          body: JSON.stringify({ model: "fixture", ...body }),
        });
      const prepared = await store.prepare(request({ input: "hi" }), state, "thread");
      await (await prepared.capture(Response.json(final.response))).text();
      const next = await store.prepare(
        request({ previous_response_id: "recovered", input: "next" }),
        state,
        "thread",
      );
      const history = (await next.request.json()).input;
      assert.deepEqual(history, [
        { role: "user", content: "hi" },
        message,
        { role: "user", content: "next" },
      ]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("recovery retains provider-completed reasoning even without an item status field", () => {
  const timeline = new ResponsesRecovery();
  const item = {
    id: "reason",
    type: "reasoning",
    encrypted_content: "completed-state",
    summary: [],
  };
  timeline.accept(
    { type: "response.output_item.added", output_index: 0, item: { ...item } },
    false,
  );
  timeline.accept({ type: "response.output_item.done", output_index: 0, item: { ...item } }, false);
  assert.deepEqual([...timeline.continue()], []);
  const final = timeline.accept(
    { type: "response.completed", response: { id: "next", status: "completed", output: [] } },
    true,
  )!;
  assert.equal(final.response.output[0].encrypted_content, "completed-state");
});
