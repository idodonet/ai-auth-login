import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { ConversationReplay } from "../src/replay.js";
import { executeGemini } from "../src/protocols/gemini.js";
import { responsesToChat } from "../src/protocols/responses.js";
import type { Wire } from "../src/protocols/anthropic.js";
import type { CredentialState } from "../src/providers/contract.js";

// Mirrors CPA v8.0.39 antigravity_reasoning_replay_test.go's consecutive and
// trailing signed-text segments, through our actual OpenAI SDK conversion path.
const fragments = [
  [{ text: "a" }],
  [{ text: "b", thoughtSignature: "signature-one" }],
  [{ text: "c" }],
  [{ text: "", thoughtSignature: "signature-two" }],
  [{ text: "tail" }],
];
const expectedParts = [
  { text: "ab", thoughtSignature: "signature-one" },
  { text: "c", thoughtSignature: "signature-two" },
  { text: "tail" },
];
const nativeResponse = (parts: Wire[], stream: boolean): Response => {
  if (!stream)
    return Response.json({
      candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
    });
  return new Response(
    fragments
      .map(
        (frame, index) =>
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { role: "model", parts: frame },
                ...(index === fragments.length - 1 ? { finishReason: "STOP" } : {}),
              },
            ],
          })}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
};

for (const provider of ["antigravity", "gemini", "vertex", "aistudio"] as const) {
  for (const stream of [false, true]) {
    test(`${provider} SDK Chat preserves signed visible text across durable replay (${stream ? "stream" : "JSON"})`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "ai-auth-gemini-text-"));
      let replay = new ConversationReplay({ directory });
      const state: CredentialState = {
        provider,
        authenticatedAt: null,
        credentials: { apiKey: "fixture" },
      };
      let generations = 0;
      let replayed: Wire | undefined;
      const sdk = new OpenAI({
        apiKey: "fixture",
        maxRetries: 0,
        baseURL: "https://fixture.invalid/v1",
        fetch: async (input, init) => {
          const prepared = await replay.prepare(new Request(input, init), state, "thread");
          return prepared.capture(
            await executeGemini(prepared.request, async (body) => {
              if (generations++ === 0) return nativeResponse(expectedParts, stream);
              replayed = body;
              return nativeResponse([{ text: "next" }], false);
            }),
          );
        },
      });
      try {
        let text = "";
        if (stream) {
          for await (const chunk of await sdk.chat.completions.create({
            model: "gemini",
            messages: [{ role: "user", content: "question" }],
            stream: true,
          }))
            text += chunk.choices[0]?.delta.content ?? "";
        } else {
          const answer = await sdk.chat.completions.create({
            model: "gemini",
            messages: [{ role: "user", content: "question" }],
          });
          text = answer.choices[0].message.content ?? "";
        }
        assert.equal(text, "abctail");
        // A fresh store proves disk replay rather than an in-memory converter shortcut.
        replay = new ConversationReplay({ directory });
        await sdk.chat.completions.create({
          model: "gemini",
          messages: [
            { role: "user", content: "question" },
            { role: "assistant", content: text },
            { role: "user", content: "next" },
          ],
        });
        assert.deepEqual(replayed?.contents[1].parts, expectedParts);
        assert.ok(replayed?.contents[1].parts.every((part: Wire) => part.thought === undefined));
        assert.equal(generations, 2);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}

for (const stream of [false, true]) {
  test(`SDK Responses seals visible signatures and restores previous_response_id (${stream ? "stream" : "JSON"})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "ai-auth-gemini-response-text-"));
    let replay = new ConversationReplay({ directory });
    const state: CredentialState = {
      provider: "antigravity",
      authenticatedAt: null,
      credentials: { accountId: "fixture" },
    };
    let generations = 0;
    let replayed: Wire | undefined;
    const sdk = new OpenAI({
      apiKey: "fixture",
      maxRetries: 0,
      baseURL: "https://fixture.invalid/v1",
      fetch: async (input, init) => {
        const prepared = await replay.prepare(new Request(input, init), state, "thread");
        if (generations > 0) {
          const chat = responsesToChat(await prepared.request.clone().json());
          assert.deepEqual(chat.messages[1].gemini_text_parts, expectedParts);
        }
        return prepared.capture(
          await executeGemini(prepared.request, async (body) => {
            if (generations++ === 0) return nativeResponse(expectedParts, stream);
            replayed = body;
            return nativeResponse([{ text: "next" }], false);
          }),
        );
      },
    });
    try {
      let answer: Wire | undefined;
      let deltas = "";
      if (stream) {
        for await (const event of await sdk.responses.create({
          model: "gemini",
          input: "question",
          stream: true,
        })) {
          if (event.type === "response.output_text.delta") deltas += event.delta;
          if (event.type === "response.completed") answer = event.response;
          assert.equal(JSON.stringify(event).includes("gemini_text_parts"), false);
        }
        assert.equal(deltas, "abctail");
      } else answer = await sdk.responses.create({ model: "gemini", input: "question" });
      assert.ok(answer);
      assert.equal(
        answer.output.find((item: Wire) => item.type === "message").content[0].text,
        "abctail",
      );
      assert.ok(answer.output.find((item: Wire) => item.type === "reasoning").encrypted_content);
      assert.equal(JSON.stringify(answer).includes("signature-one"), false);
      replay = new ConversationReplay({ directory });
      await sdk.responses.create({
        model: "gemini",
        previous_response_id: answer.id,
        input: "next",
      });
      assert.deepEqual(replayed?.contents[1].parts, expectedParts);
      assert.equal(generations, 2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("Gemini signed text carrier rejects changed content and never uses pinned Chat conversion", async () => {
  const make = (content: string, path = "chat/completions") =>
    new Request(`https://fixture.invalid/v1/${path}`, {
      method: "POST",
      body: JSON.stringify({
        model: "gemini",
        messages: [
          {
            role: "assistant",
            content,
            gemini_text_parts: expectedParts,
          },
        ],
      }),
    });
  let nativeCalls = 0;
  const sendNative = async (body: Wire, _signal: AbortSignal, operation?: string) => {
    nativeCalls++;
    assert.deepEqual(body.contents[0].parts, expectedParts);
    return operation === "count"
      ? Response.json({ totalTokens: 3 })
      : nativeResponse([{ text: "next" }], false);
  };
  const sendChat = async () => {
    assert.fail("Native replay carrier was sent to pinned Chat translator");
  };
  const invalid = await executeGemini(make("changed"), sendNative, false, sendChat);
  assert.equal(invalid.status, 400);
  assert.equal(nativeCalls, 0);
  assert.equal((await executeGemini(make("abctail"), sendNative, false, sendChat)).status, 200);
  assert.equal(
    (
      await executeGemini(
        make("abctail", "chat/completions/count_tokens"),
        sendNative,
        false,
        sendChat,
      )
    ).status,
    200,
  );
  assert.equal(nativeCalls, 2);
});

test("Gemini signed visible text preserves media order and rejects ambiguous segment boundaries", async () => {
  const make = (textParts: Wire[]) =>
    new Request("https://fixture.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini",
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "before" },
              { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
              { type: "text", text: "after" },
            ],
            gemini_text_parts: textParts,
          },
        ],
      }),
    });
  const textParts = [
    { text: "before", thoughtSignature: "first" },
    { text: "after", thoughtSignature: "second" },
  ];
  let sent = 0;
  const send = async (body: Wire) => {
    sent++;
    assert.deepEqual(body.contents[0].parts, [
      textParts[0],
      { inlineData: { mimeType: "image/png", data: "aW1hZ2U=" } },
      textParts[1],
    ]);
    return nativeResponse([{ text: "next" }], false);
  };
  assert.equal((await executeGemini(make(textParts), send)).status, 200);
  assert.equal(
    (await executeGemini(make([{ text: "beforeafter", thoughtSignature: "ambiguous" }]), send))
      .status,
    400,
  );
  assert.equal(sent, 1);
});

test("Unsigned Gemini Responses do not invent reasoning items", async () => {
  for (const stream of [false, true]) {
    const sdk = new OpenAI({
      apiKey: "fixture",
      maxRetries: 0,
      baseURL: "https://fixture.invalid/v1",
      fetch: async (input, init) =>
        executeGemini(new Request(input, init), async () =>
          stream
            ? new Response(
                `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }] })}\n\n`,
                { headers: { "content-type": "text/event-stream" } },
              )
            : nativeResponse([{ text: "answer" }], false),
        ),
    });
    if (stream) {
      for await (const event of await sdk.responses.create({
        model: "gemini",
        input: "question",
        stream: true,
      }))
        if (event.type === "response.completed")
          assert.deepEqual(
            event.response.output.map((item) => item.type),
            ["message"],
          );
    } else
      assert.deepEqual(
        (await sdk.responses.create({ model: "gemini", input: "question" })).output.map(
          (item) => item.type,
        ),
        ["message"],
      );
  }
});

for (const kind of ["text", "thought", "tool"] as const) {
  for (const stream of [false, true]) {
    test(`Detached Gemini ${kind} signatures stay attached to their preceding part (${stream ? "stream" : "JSON"})`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "ai-auth-gemini-detached-"));
      const replay = new ConversationReplay({ directory });
      const state: CredentialState = {
        provider: "antigravity",
        authenticatedAt: null,
        credentials: { accountId: "fixture" },
      };
      let generations = 0;
      let replayed: Wire | undefined;
      const prefix =
        kind === "tool"
          ? { functionCall: { id: "lookup", name: "lookup", args: { key: "value" } } }
          : {
              text: kind === "thought" ? "thinking" : "answer",
              ...(kind === "thought" ? { thought: true } : {}),
            };
      // Both a bare signature and an empty-text signature are observed upstream.
      const parts = [
        prefix,
        { thoughtSignature: "detached-signature" },
        { text: "", thoughtSignature: "detached-signature" },
        ...(kind === "thought" ? [{ text: "answer" }] : []),
      ];
      const sdk = new OpenAI({
        apiKey: "fixture",
        maxRetries: 0,
        baseURL: "https://fixture.invalid/v1",
        fetch: async (input, init) => {
          const prepared = await replay.prepare(new Request(input, init), state, "thread");
          return prepared.capture(
            await executeGemini(
              prepared.request,
              async (body) => {
                if (generations++ !== 0) {
                  replayed = body;
                  return nativeResponse([{ text: "next" }], false);
                }
                if (!stream) return nativeResponse(parts, false);
                return new Response(
                  parts
                    .map(
                      (part, index) =>
                        `data: ${JSON.stringify({ candidates: [{ content: { parts: [part] }, ...(index === parts.length - 1 ? { finishReason: "STOP" } : {}) }] })}\n\n`,
                    )
                    .join(""),
                  { headers: { "content-type": "text/event-stream" } },
                );
              },
              false,
              undefined,
              true,
            ),
          );
        },
      });
      try {
        const assistant: Wire = { role: "assistant", content: kind === "tool" ? null : "answer" };
        const tools = [
          {
            type: "function" as const,
            function: { name: "lookup", parameters: { type: "object" } },
          },
        ];
        if (stream) {
          let text = "";
          const calls = new Map<number, Wire>();
          for await (const chunk of await sdk.chat.completions.create({
            model: "gemini",
            messages: [{ role: "user", content: "question" }],
            tools,
            stream: true,
          })) {
            const delta = chunk.choices[0]?.delta;
            text += delta?.content ?? "";
            for (const call of delta?.tool_calls ?? []) {
              if (call.function?.name)
                calls.set(call.index, {
                  id: call.id,
                  type: "function",
                  function: { ...call.function },
                });
            }
          }
          assert.equal(text, kind === "tool" ? "" : "answer");
          assert.equal(calls.size, kind === "tool" ? 1 : 0);
          if (calls.size) assistant.tool_calls = [...calls.values()];
        } else {
          const answer = await sdk.chat.completions.create({
            model: "gemini",
            messages: [{ role: "user", content: "question" }],
            tools,
          });
          assert.equal(answer.choices[0].message.content, assistant.content);
          if (answer.choices[0].message.tool_calls) {
            assistant.tool_calls = answer.choices[0].message.tool_calls.map((call: any) => ({
              id: call.id,
              type: call.type,
              function: call.function,
            }));
            assert.equal(assistant.tool_calls.length, 1);
          }
        }
        await sdk.chat.completions.create({
          model: "gemini",
          tools,
          messages: [
            { role: "user", content: "question" },
            assistant as any,
            ...(kind === "tool"
              ? [{ role: "tool" as const, tool_call_id: "lookup", content: "{}" }]
              : []),
            { role: "user", content: "next" },
          ],
        });
        assert.deepEqual(replayed?.contents[1].parts, [
          { ...prefix, thoughtSignature: "detached-signature" },
          ...(kind === "thought" ? [{ text: "answer" }] : []),
        ]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}

for (const scenario of [
  {
    name: "direct thought signature replaces an unbound prefix",
    parts: [
      { text: "", thought: true, thoughtSignature: "prefix" },
      { text: "hidden", thought: true, thoughtSignature: "direct" },
      { text: "answer" },
    ],
    expected: [{ text: "hidden", thought: true, thoughtSignature: "direct" }, { text: "answer" }],
  },
  {
    name: "repeated detached thought signature does not split a later segment",
    parts: [
      { text: "a", thought: true },
      { text: "", thought: true, thoughtSignature: "one" },
      { text: "b", thought: true },
      { text: "", thought: true, thoughtSignature: "one" },
      { text: "c", thought: true, thoughtSignature: "two" },
      { text: "answer" },
    ],
    expected: [
      { text: "a", thought: true, thoughtSignature: "one" },
      { text: "bc", thought: true, thoughtSignature: "two" },
      { text: "answer" },
    ],
  },
  {
    name: "direct tool signature replaces an unbound prefix",
    parts: [
      { text: "", thoughtSignature: "prefix" },
      { functionCall: { id: "lookup", name: "lookup", args: {} }, thoughtSignature: "direct" },
    ],
    expected: [
      { functionCall: { id: "lookup", name: "lookup", args: {} }, thoughtSignature: "direct" },
    ],
  },
  {
    name: "unbound prefix waits for the entire fragmented visible segment",
    parts: [{ thoughtSignature: "prefix" }, { text: "a" }, { text: "b" }],
    expected: [{ text: "ab", thoughtSignature: "prefix" }],
  },
]) {
  test(`Gemini streamed Responses ${scenario.name}`, async () => {
    let generations = 0;
    let replayed: Wire | undefined;
    const sdk = new OpenAI({
      apiKey: "fixture",
      maxRetries: 0,
      baseURL: "https://fixture.invalid/v1",
      fetch: async (input, init) =>
        executeGemini(
          new Request(input, init),
          async (body) => {
            if (generations++ !== 0) {
              replayed = body;
              return nativeResponse([{ text: "next" }], false);
            }
            return new Response(
              scenario.parts
                .map(
                  (part, index) =>
                    `data: ${JSON.stringify({ candidates: [{ content: { parts: [part] }, ...(index === scenario.parts.length - 1 ? { finishReason: "STOP" } : {}) }] })}\n\n`,
                )
                .join(""),
              { headers: { "content-type": "text/event-stream" } },
            );
          },
          false,
          undefined,
          true,
        ),
    });
    let answer: Wire | undefined;
    for await (const event of await sdk.responses.create({
      model: "gemini",
      input: "question",
      stream: true,
    }))
      if (event.type === "response.completed") answer = event.response;
    assert.ok(answer);
    await sdk.responses.create({
      model: "gemini",
      input: [
        { role: "user", content: "question" },
        ...answer.output,
        { role: "user", content: "next" },
      ],
    });
    assert.deepEqual(replayed?.contents[1].parts, scenario.expected);
  });
}

for (const stream of [false, true]) {
  test(`Gemini pending signatures do not cross media or semantic boundaries (${stream ? "stream" : "JSON"})`, async () => {
    const media = { inlineData: { mimeType: "image/png", data: "aW1hZ2U=" } };
    for (const fixture of [
      { parts: [{ thoughtSignature: "prefix" }, media, { text: "after" }], signedThoughts: [] },
      {
        parts: [
          { thought: true, thoughtSignature: "prefix" },
          { thought: true, text: "before" },
          media,
          { thought: true, text: "after" },
          { text: "answer" },
        ],
        signedThoughts: [{ text: "before", signature: "prefix" }],
      },
      {
        parts: [
          { thought: true, thoughtSignature: "prefix" },
          { text: "answer" },
          { thought: true, text: "after" },
        ],
        signedThoughts: [],
      },
      {
        parts: [
          { thought: true, thoughtSignature: "prefix" },
          { functionCall: { name: "lookup", args: {} } },
          { thought: true, text: "after" },
        ],
        signedThoughts: [],
      },
    ]) {
      const sdk = new OpenAI({
        apiKey: "fixture",
        maxRetries: 0,
        baseURL: "https://fixture.invalid/v1",
        fetch: async (input, init) =>
          executeGemini(new Request(input, init), async () =>
            stream
              ? new Response(
                  fixture.parts
                    .map(
                      (part, index) =>
                        `data: ${JSON.stringify({ candidates: [{ content: { parts: [part] }, ...(index === fixture.parts.length - 1 ? { finishReason: "STOP" } : {}) }] })}\n\n`,
                    )
                    .join(""),
                  { headers: { "content-type": "text/event-stream" } },
                )
              : nativeResponse(fixture.parts, false),
          ),
      });
      const messages: Wire[] = [];
      if (stream) {
        for await (const chunk of await sdk.chat.completions.create({
          model: "gemini",
          messages: [{ role: "user", content: "question" }],
          stream: true,
        }))
          messages.push(chunk.choices[0].delta);
      } else
        messages.push(
          (
            await sdk.chat.completions.create({
              model: "gemini",
              messages: [{ role: "user", content: "question" }],
            })
          ).choices[0].message,
        );
      let thought = "";
      const signedThoughts: Array<{ text: string; signature: string }> = [];
      for (const message of messages) {
        for (const part of message.reasoning_blocks ?? []) {
          thought += part.text;
          if (part.thoughtSignature) {
            signedThoughts.push({ text: thought, signature: part.thoughtSignature });
            thought = "";
          }
        }
        assert.ok((message.gemini_text_parts ?? []).every((part: Wire) => !part.thoughtSignature));
        assert.ok((message.tool_calls ?? []).every((call: Wire) => !call.thought_signature));
      }
      assert.deepEqual(signedThoughts, fixture.signedThoughts);
    }
  });
}
