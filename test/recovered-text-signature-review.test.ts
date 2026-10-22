import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderSession } from "../src/session.js";
import { reasoningPrefix, seal, unseal } from "../src/protocols/capsules.js";
import { chatToResponses, responsesToChat } from "../src/protocols/responses.js";
import { withoutRecoveredTextSignatures } from "../src/protocols/responses-recovery.js";

for (const api of ["chat", "responses"] as const) {
  test(`${api}: recovered Gemini text is replayed without cross-generation signatures`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "ai-auth-recovered-signature-"));
    const bodies: Record<string, any>[] = [];
    const session = new ProviderSession({
      replay: { directory },
      state: JSON.stringify({
        version: 1,
        provider: "gemini",
        authenticatedAt: null,
        credentials: { apiKey: "fixture" },
      }),
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === "GET") return Response.json({ models: [] });
        bodies.push(await request.json());
        const first = bodies.length === 1;
        const value = {
          responseId: first ? "initial" : "continued",
          candidates: [
            {
              index: 0,
              content: {
                role: "model",
                parts: [
                  {
                    text: first ? "Hel" : "lo",
                    thoughtSignature: first ? "signed-first-generation" : "signed-new-context",
                  },
                ],
              },
              ...(!first ? { finishReason: "STOP" } : {}),
            },
          ],
        };
        return bodies.length < 3
          ? new Response(`data: ${JSON.stringify(value)}\n\n`, {
              headers: { "content-type": "text/event-stream" },
            })
          : Response.json(value);
      },
    });
    try {
      const ready = await session.createSDK({ timeout: 5000, maxRetries: 0, streamRetries: 1 });
      assert.ok(ready.ok);
      const sdk = ready.value;
      if (api === "chat") {
        let answer = "";
        for await (const chunk of await sdk.chat.completions.create({
          model: "gemini",
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        }))
          answer += chunk.choices[0]?.delta.content ?? "";
        assert.equal(answer, "Hello");
        await sdk.chat.completions.create({
          model: "gemini",
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: answer },
            { role: "user", content: "next" },
          ],
        });
      } else {
        const output = await sdk.responses.stream({ model: "gemini", input: "hi" }).finalResponse();
        assert.equal(output.output_text, "Hello");
        for (const item of output.output) {
          if (item.type === "reasoning" && item.encrypted_content?.startsWith(reasoningPrefix)) {
            assert.equal(
              unseal(reasoningPrefix, item.encrypted_content).gemini_text_parts,
              undefined,
            );
          }
        }
        await sdk.responses.create({
          model: "gemini",
          previous_response_id: output.id,
          input: "next",
        });
      }
      assert.equal(bodies.length, 3);
      const replayed = bodies[2].contents.filter(
        (turn: Record<string, any>) => turn.role === "model",
      );
      assert.ok(replayed.length > 0);
      assert.equal(JSON.stringify(replayed).includes("thoughtSignature"), false);
    } finally {
      await session.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("signed Chat history roundtrips through Responses without attaching text to another message", () => {
  const parts = [{ text: "answer", thoughtSignature: "signed-text" }];
  const body = {
    model: "gemini",
    messages: [
      { role: "user", content: "question" },
      { role: "assistant", content: "answer", gemini_text_parts: parts },
      { role: "user", content: "next" },
    ],
  };
  const roundtrip = responsesToChat(chatToResponses(body));
  assert.equal(roundtrip.messages.length, 3);
  assert.deepEqual(roundtrip.messages[1].content, [{ type: "text", text: "answer" }]);
  assert.deepEqual(roundtrip.messages[1].gemini_text_parts, parts);
  assert.equal(roundtrip.messages[0].gemini_text_parts, undefined);
});

test("recovery strips only context-bound text signatures and handles malformed private carriers", () => {
  const native = { type: "reasoning", encrypted_content: "native-provider-opaque-state" };
  assert.deepEqual(withoutRecoveredTextSignatures(native), native);
  const blocks = [{ type: "thinking", thinking: "completed", signature: "complete-signature" }];
  const cleaned = withoutRecoveredTextSignatures({
    type: "reasoning",
    encrypted_content: seal(reasoningPrefix, {
      reasoning_blocks: blocks,
      gemini_text_parts: [{ text: "partial", thoughtSignature: "stale" }],
    }),
  });
  assert.deepEqual(unseal(reasoningPrefix, cleaned.encrypted_content), {
    reasoning_blocks: blocks,
  });
  assert.equal(
    withoutRecoveredTextSignatures({
      type: "reasoning",
      encrypted_content: reasoningPrefix + "invalid",
    }).encrypted_content,
    undefined,
  );
});
