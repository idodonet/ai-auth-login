import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationReplay } from "../src/replay.js";
import type { CredentialState } from "../src/providers/contract.js";

const request = (body: unknown, path = "chat/completions") =>
  new Request(`https://fixture.invalid/v1/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
const tool = (name: string) => ({
  type: "function",
  function: { name, parameters: { type: "object" } },
});

test("Antigravity chat restores historical signatures when only the current tool menu changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ai-auth-replay-menu-"));
  try {
    const store = new ConversationReplay({ directory });
    const state: CredentialState = {
      provider: "antigravity",
      authenticatedAt: null,
      credentials: { accountId: "a", project: "p" },
    };
    const history = [
      { role: "system", content: "policy" },
      { role: "user", content: "question" },
    ];
    const assistant = { role: "assistant", content: "answer" };
    const prepared = await store.prepare(
      request({ model: "gemini", messages: history, tools: [tool("before")] }),
      state,
      "thread",
    );
    await prepared.capture(
      Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              ...assistant,
              reasoning_blocks: [{ text: "thought", thought: true, thoughtSignature: "signature" }],
            },
          },
        ],
      }),
    );
    const next = {
      model: "gemini",
      messages: [...history, assistant, { role: "user", content: "next" }],
      tools: [tool("after")],
      tool_choice: "none",
    };
    const restored = await store.prepare(request(next), state, "thread");
    assert.equal(
      (await restored.request.json()).messages[2].reasoning_blocks[0].thoughtSignature,
      "signature",
    );

    for (const [body, credentials, conversation] of [
      [
        {
          ...next,
          messages: [{ ...history[0], content: "different policy" }, ...next.messages.slice(1)],
        },
        state.credentials,
        "thread",
      ],
      [
        {
          ...next,
          messages: [
            history[0],
            { ...history[1], content: "different question" },
            ...next.messages.slice(2),
          ],
        },
        state.credentials,
        "thread",
      ],
      [next, { ...state.credentials, accountId: "other" }, "thread"],
      [next, { ...state.credentials, project: "other" }, "thread"],
      [next, state.credentials, "other"],
    ] as const) {
      const isolated = await store.prepare(request(body), { ...state, credentials }, conversation);
      assert.equal((await isolated.request.json()).messages[2].reasoning_blocks, undefined);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Other providers and native Antigravity protocols retain tool schema isolation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ai-auth-replay-menu-isolation-"));
  try {
    const store = new ConversationReplay({ directory });
    for (const provider of ["claude", "gemini", "codex", "xai"] as const) {
      const state: CredentialState = {
        provider,
        authenticatedAt: null,
        credentials: { accountId: "a" },
      };
      const history = [{ role: "user", content: "question" }];
      const assistant = { role: "assistant", content: "answer" };
      const prepared = await store.prepare(
        request({ model: "fixture", messages: history, tools: [tool("before")] }),
        state,
        "thread",
      );
      await prepared.capture(
        Response.json({
          choices: [
            { finish_reason: "stop", message: { ...assistant, reasoning_signature: "signature" } },
          ],
        }),
      );
      const next = await store.prepare(
        request({ model: "fixture", messages: [...history, assistant], tools: [tool("after")] }),
        state,
        "thread",
      );
      assert.equal((await next.request.json()).messages[1].reasoning_signature, undefined);
    }
    const state: CredentialState = {
      provider: "antigravity",
      authenticatedAt: null,
      credentials: { accountId: "a" },
    };
    const history = [{ role: "user", parts: [{ text: "question" }] }];
    const output = { role: "model", parts: [{ text: "answer", thoughtSignature: "signature" }] };
    const nativeRequest = (tools: unknown, contents: unknown) =>
      request({ contents, tools }, "models/gemini:generateContent");
    const prepared = await store.prepare(nativeRequest([tool("before")], history), state, "thread");
    await prepared.capture(
      Response.json({ candidates: [{ finishReason: "STOP", content: output }] }),
    );
    const next = await store.prepare(
      nativeRequest([tool("after")], [...history, { role: "model", parts: [{ text: "answer" }] }]),
      state,
      "thread",
    );
    assert.equal((await next.request.json()).contents[1].parts[0].thoughtSignature, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
