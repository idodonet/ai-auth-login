import assert from "node:assert/strict";
import test from "node:test";
import { devin, parseUserStatus, decodeProto } from "../../src/providers/devin/index.js";
import { chatCompletionToResponse } from "../../src/protocols/responses.js";
import { ProviderSession } from "../../src/session.js";
import { NativeTransport } from "../../src/native.js";
import { encodeState } from "../../src/state.js";
import type { ProviderContext, CredentialState } from "../../src/providers/contract.js";
const state: CredentialState = {
  provider: "devin",
  authenticatedAt: "2026-01-01T00:00:00Z",
  credentials: { sessionToken: "devin-session-token$secret" },
};
const b = (n: number, value: Uint8Array | string) => {
  const raw = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const varint = (value: number) => {
    const out: number[] = [];
    do {
      out.push((value % 128) | (value >= 128 ? 128 : 0));
      value = Math.floor(value / 128);
    } while (value);
    return out;
  };
  return Uint8Array.from([...varint(n * 8 + 2), ...varint(raw.length), ...raw]);
};
const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

test("Devin expiry aborts an active exchange and rejects late credentials", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let exchangeSignal: AbortSignal | undefined;
  let resolve!: (response: Response) => void;
  const result = await devin.beginAuth({
    signal: new AbortController().signal,
    fetch: async (_url, init) => {
      exchangeSignal = init?.signal as AbortSignal;
      return new Promise<Response>((done) => {
        resolve = done;
      });
    },
  });
  assert.ok(result.ok && result.value.kind === "callback");
  const pending = result.value.complete("authorization-code");
  t.mock.timers.tick(600_000);
  assert.equal(exchangeSignal?.aborted, true);
  resolve(Response.json({ token: "late-token" }));
  const expired = await pending;
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.error.code, "auth-expired");
});
const account = b(
  1,
  join(
    b(7, "test@example.com"),
    b(36, "user"),
    b(
      13,
      join(
        b(1, b(2, "Pro")),
        Uint8Array.from([
          112, 30, 120, 80, 136, 1, 128, 226, 207, 170, 6, 144, 1, 128, 226, 207, 170, 6,
        ]),
      ),
    ),
  ),
);
test("Devin strict quota decoder preserves daily/weekly percentages and reset timestamps", () => {
  const result = parseUserStatus(account);
  assert.equal(result.email, "test@example.com");
  assert.equal(result.plan, "Pro");
  assert.equal(result.daily, 30);
  assert.equal(result.weekly, 80);
  assert.ok(result.dailyReset?.endsWith("Z"));
  assert.throws(() => decodeProto(Uint8Array.from([10, 100, 1])));
  assert.throws(() => decodeProto(Uint8Array.from([0])));
  assert.throws(() => parseUserStatus(Uint8Array.from([10, 2, 106, 10])));
  const absent = parseUserStatus(b(1, b(7, "a")));
  assert.equal(absent.daily, null);
  assert.equal(absent.weekly, null);
});

test("Devin explicitly validates once and skips status during SDK requests", async () => {
  let statuses = 0;
  const session = new ProviderSession({
    state: encodeState(state),
    fetch: async (url) => {
      if (String(url).endsWith("GetUserStatus")) {
        statuses++;
        return new Response(Buffer.from(account));
      }
      const payload = b(3, "hello");
      const trailer = new TextEncoder().encode("{}");
      return new Response(
        Buffer.from(
          join(
            Uint8Array.from([0, 0, 0, 0, payload.length]),
            payload,
            Uint8Array.from([2, 0, 0, 0, trailer.length]),
            trailer,
          ),
        ),
      );
    },
  });
  try {
    assert.deepEqual(await session.checkAuth(), { ok: true, value: { valid: true } });
    assert.equal(statuses, 1);
    const sdk = await session.createSDK();
    assert.ok(sdk.ok);
    assert.equal(statuses, 2);
    const chat = await sdk.value.chat.completions.create({
      model: "swe-2",
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(chat.choices[0]?.message.content, "hello");
    assert.equal(statuses, 2);
  } finally {
    await session.close();
  }
});
test("Devin headless PKCE validates callback state and exchanges real code", async () => {
  let exchange: any;
  const context: ProviderContext = {
    signal: new AbortController().signal,
    fetch: async (url, init) => {
      assert.equal(String(url), "https://api.devin.ai/auth/cli/token");
      exchange = JSON.parse(init!.body as string);
      return Response.json({ token: "jwt" });
    },
  };
  const result = await devin.beginAuth(context);
  assert.ok(result.ok);
  if (!result.ok || result.value.kind !== "callback") {
    return;
  }
  const url = new URL(result.value.url);
  assert.equal(url.searchParams.get("cli_pkce_marker"), "1");
  assert.equal(url.searchParams.has("redirect_uri"), false);
  const bad = await result.value.complete("http://127.0.0.1/callback?code=a&state=wrong");
  assert.equal(bad.ok, false);
  const complete = await result.value.complete(
    `http://127.0.0.1/callback?code=real&state=${url.searchParams.get("state")}`,
  );
  assert.ok(complete.ok);
  assert.equal(exchange.code, "real");
  assert.ok(exchange.code_verifier.length >= 43);
  if (complete.ok) {
    assert.equal(complete.value.credentials.sessionToken, "devin-session-token$jwt");
  }
  const repeated = await result.value.complete("real");
  assert.equal(repeated.ok, false);
});
test("Devin sends protobuf status and framed native chat rather than OpenAI upstream", async () => {
  const calls: string[] = [];
  const context: ProviderContext = {
    signal: new AbortController().signal,
    fetch: async (url, init) => {
      calls.push(String(url));
      assert.equal(
        new Headers(init?.headers).get("Authorization"),
        "Basic devin-session-token$secret-devin-session-token$secret",
      );
      if (String(url).endsWith("GetUserStatus")) {
        return new Response(Buffer.from(account));
      }
      assert.ok(String(url).endsWith("GetChatMessage"));
      const request = new Uint8Array(init!.body as Buffer);
      const proto = decodeProto(request.slice(5));
      assert.equal(new TextDecoder().decode(proto.get(21)![0] as Uint8Array), "swe-2-high");
      const message = b(3, "hello"),
        trailer = new TextEncoder().encode("{}");
      const frame = (flag: number, payload: Uint8Array) =>
        join(Uint8Array.from([flag, 0, 0, 0, payload.length]), payload);
      return new Response(Buffer.from(join(frame(0, message), frame(2, trailer))));
    },
  };
  const quota = await devin.getQuota(state, context);
  assert.ok(quota.ok);
  if (quota.ok) {
    assert.equal(quota.value.windows[1]?.remainingPercent, 80);
  }
  const response = await devin.execute(
    new Request("http://internal/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "swe-2", messages: [{ role: "user", content: "hi" }] }),
    }),
    state,
    context,
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, "hello");
  assert.equal(calls.length, 2);
});
test("Devin streams text and tool deltas, rejects incomplete native streams", async () => {
  const frame = (flag: number, payload: Uint8Array) =>
    join(Uint8Array.from([flag, 0, 0, 0, payload.length]), payload);
  const call = b(6, join(b(1, "call1"), b(2, "weather"), b(3, '{"city":"Paris"}')));
  const context: ProviderContext = {
    signal: new AbortController().signal,
    fetch: async () =>
      new Response(
        Buffer.from(
          join(frame(0, b(3, "hello")), frame(0, call), frame(2, new TextEncoder().encode("{}"))),
        ),
      ),
  };
  const response = await devin.execute(
    new Request("http://internal/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "swe-2",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    }),
    state,
    context,
  );
  const content = await response.text();
  assert.match(content, /hello/);
  assert.match(content, /weather/);
  assert.match(content, /tool_calls/);
  assert.match(content, /\[DONE\]/);
  const incomplete = await devin.execute(
    new Request("http://internal/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "swe-2", messages: [{ role: "user", content: "hi" }] }),
    }),
    state,
    { ...context, fetch: async () => new Response(Buffer.from(frame(0, b(3, "hello")))) },
  );
  assert.equal(incomplete.status, 502);
});

test("Devin preserves thinking and incomplete or filtered native completion reasons", async () => {
  const frame = (flag: number, payload: Uint8Array) => {
    const header = new Uint8Array(5);
    header[0] = flag;
    new DataView(header.buffer).setUint32(1, payload.length);
    return join(header, payload);
  };
  for (const [stopReason, finish] of [
    [1, "length"],
    [3, "length"],
    [11, "content_filter"],
  ] as const) {
    for (const stream of [false, true]) {
      const response = await devin.execute(
        new Request("http://internal/v1/chat/completions", {
          method: "POST",
          body: JSON.stringify({
            model: "swe-2",
            stream,
            messages: [{ role: "user", content: "hello" }],
          }),
        }),
        state,
        {
          signal: new AbortController().signal,
          fetch: async () =>
            new Response(
              Buffer.from(
                join(
                  frame(
                    0,
                    join(
                      b(9, "Thinking"),
                      b(9, " more"),
                      b(3, "partial"),
                      Uint8Array.from([40, stopReason]),
                    ),
                  ),
                  frame(2, new TextEncoder().encode("{}")),
                ),
              ),
            ),
        },
      );
      assert.equal(response.status, 200);
      if (stream) {
        const events = await response.text();
        assert.match(events, /"reasoning_content":"Thinking"/);
        assert.match(events, /"reasoning_content":" more"/);
        assert.ok(events.includes(`"finish_reason":"${finish}"`));
      } else {
        const result = await response.json();
        assert.equal(result.choices[0].message.reasoning_content, "Thinking more");
        assert.equal(result.choices[0].finish_reason, finish);
        const translated = chatCompletionToResponse(result, { model: "swe-2", input: "hello" });
        assert.equal(translated.status, "incomplete");
        assert.equal(
          translated.incomplete_details.reason,
          finish === "length" ? "max_output_tokens" : "content_filter",
        );
        assert.equal(translated.output[0].summary[0].text, "Thinking more");
      }
    }
  }
});

// Management-center 714de076 hasDevinQuotaObservation rejects an entirely unknown response.
test("Devin quota rejects empty observations without rejecting explicit zero", async () => {
  const read = (payload: Uint8Array) =>
    devin.getQuota(state, {
      signal: new AbortController().signal,
      fetch: async () => new Response(Buffer.from(payload)),
    });
  const empty = await read(b(1, b(7, "account@example.invalid")));
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.error.code, "provider-error");
  const zero = await read(b(1, b(13, Uint8Array.from([112, 0]))));
  assert.ok(zero.ok);
  assert.equal(zero.value.windows[0]?.remainingPercent, 0);
  assert.equal(zero.value.windows[1]?.remainingPercent, null);
});

test("Devin delegates supported native request fields to the Go payload preparation", async () => {
  let prepared = false;
  const response = await devin.execute(
    new Request("https://internal/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "swe-2",
        top_p: 0.8,
        messages: [{ role: "user", content: "hello" }],
      }),
    }),
    state,
    {
      signal: new AbortController().signal,
      prepareDevin: async (body) => {
        prepared = true;
        assert.equal((body as Record<string, unknown>).top_p, 0.8);
        return {
          status: 200,
          url: "https://server.codeium.com/test",
          headers: [],
          body: new Uint8Array([1, 2, 3]),
        };
      },
      fetch: async (_url, init) => {
        assert.deepEqual([...new Uint8Array(init?.body as Buffer)], [1, 2, 3]);
        return new Response(Buffer.from([2, 0, 0, 0, 2, 123, 125]));
      },
    },
  );
  assert.equal(prepared, true);
  assert.equal(response.status, 200);
});

test("Devin tool continuations omit duplicate names, accept omitted IDs, and preserve repeated text", async () => {
  const frame = (payload: Uint8Array) =>
    join(Uint8Array.from([0, 0, 0, 0, payload.length]), payload);
  const payload = join(
    frame(join(b(3, "hello"), b(3, " world"))),
    frame(b(6, join(b(1, "call1"), b(2, "weather"), b(3, '{"city":')))),
    frame(b(6, join(b(1, "call1"), b(2, "weather"), b(3, '"Paris"')))),
    frame(b(6, b(4, "}"))),
    Uint8Array.from([2, 0, 0, 0, 2, 123, 125]),
  );
  for (const stream of [true, false]) {
    const response = await devin.execute(
      new Request("https://internal/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "swe-2",
          stream,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      state,
      {
        signal: new AbortController().signal,
        fetch: async () => new Response(Buffer.from(payload)),
      },
    );
    assert.equal(response.status, 200);
    if (stream) {
      const events = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)));
      const tools = events.flatMap((event) => event.choices[0]?.delta?.tool_calls ?? []);
      assert.deepEqual(
        tools.map((tool) => tool.index),
        [0, 0, 0],
      );
      assert.equal(tools.map((tool) => tool.function.name ?? "").join(""), "weather");
      assert.equal(tools.map((tool) => tool.function.arguments).join(""), '{"city":"Paris"}');
    } else {
      const message = (await response.json()).choices[0].message;
      assert.equal(message.content, "hello world");
      assert.equal(message.tool_calls.length, 1);
      assert.equal(message.tool_calls[0].function.name, "weather");
      assert.equal(message.tool_calls[0].function.arguments, '{"city":"Paris"}');
    }
  }
});

// CLIProxyAPI v8.0.39: helpers/devin_wire.go fields 9/10/21 and
// devin_executor.go supplementSignaturesFromOriginal reads signed thinking content.
test("Devin preserves complete reasoning signatures and supplies them to native replay", async () => {
  const frame = (payload: Uint8Array) =>
    join(Uint8Array.from([0, 0, 0, 0, payload.length]), payload);
  const complete = join(
    frame(join(b(9, "Think"), b(10, "sealed.v1."))),
    frame(join(b(9, " more"), b(10, "signature"), b(21, "sealed"), b(3, "Answer"))),
    Uint8Array.from([2, 0, 0, 0, 2, 123, 125]),
  );
  const blocks = [
    {
      type: "thinking",
      thinking: "Think more",
      signature: "sealed.v1.signature",
      signature_type: "sealed",
    },
  ];
  let message: any;
  for (const stream of [true, false]) {
    const response = await devin.execute(
      new Request("https://internal/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "swe-2",
          stream,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      state,
      {
        signal: new AbortController().signal,
        fetch: async () => new Response(Buffer.from(complete)),
      },
    );
    if (stream) {
      const events = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)));
      assert.deepEqual(
        events.flatMap((event) => event.choices[0]?.delta?.reasoning_blocks ?? []),
        blocks,
      );
      const signed = events.findIndex((event) => event.choices[0]?.delta?.reasoning_blocks);
      const stopped = events.findIndex((event) => event.choices[0]?.finish_reason);
      assert.ok(signed >= 0 && stopped > signed);
    } else {
      message = (await response.json()).choices[0].message;
      assert.equal(message.reasoning_content, "Think more");
      assert.deepEqual(message.reasoning_blocks, blocks);
      const converted = chatCompletionToResponse(
        {
          id: "completed",
          model: "swe-2",
          choices: [{ message, finish_reason: "stop" }],
        },
        { model: "swe-2" },
      );
      assert.ok(converted.output.find((item: any) => item.type === "reasoning")?.encrypted_content);
    }
  }
  let prepared = 0;
  const ctx: ProviderContext = {
    signal: new AbortController().signal,
    prepareDevin: async (body) => {
      prepared++;
      const assistant = (body as any).messages[1];
      assert.deepEqual(assistant.content, [...blocks, { type: "text", text: "Answer" }]);
      return {
        status: 200,
        url: "https://server.codeium.com/test",
        headers: [],
        body: new Uint8Array(),
      };
    },
    fetch: async () => new Response(Buffer.from([2, 0, 0, 0, 2, 123, 125])),
  };
  const resume = (assistant: any) =>
    new Request("https://internal/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "swe-2",
        messages: [
          { role: "user", content: "hello" },
          assistant,
          { role: "user", content: "continue" },
        ],
      }),
    });
  assert.equal((await devin.execute(resume(message), state, ctx)).status, 200);
  assert.equal(
    (await devin.execute(resume({ ...message, reasoning_content: "changed" }), state, ctx)).status,
    400,
  );
  assert.equal(prepared, 1);
});

test("Devin signed replay reaches real Go preparation as native thinking and signature fields", async () => {
  const native = new NativeTransport();
  let checked = false;
  try {
    const response = await devin.execute(
      new Request("https://internal/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "swe-2",
          top_p: 0.8,
          messages: [
            { role: "user", content: "hello" },
            {
              role: "assistant",
              content: "answer",
              reasoning_content: "Thinking",
              reasoning_blocks: [
                {
                  type: "thinking",
                  thinking: "Thinking",
                  signature: "sealed.v1.fixture",
                  signature_type: "sealed",
                },
              ],
            },
            { role: "user", content: "continue" },
          ],
        }),
      }),
      state,
      {
        signal: AbortSignal.timeout(10_000),
        prepareDevin: native.prepareDevin.bind(native),
        fetch: async (_url, init) => {
          const raw = new Uint8Array(init?.body as Buffer);
          const prompts = (decodeProto(raw.slice(5)).get(3) ?? []).map((prompt) =>
            decodeProto(prompt as Uint8Array),
          );
          const assistant = prompts.find((prompt) => prompt.get(2)?.[0] === 2);
          assert.ok(assistant);
          const value = (field: number) =>
            new TextDecoder().decode(assistant.get(field)?.[0] as Uint8Array);
          assert.equal(value(11), "Thinking");
          assert.equal(value(12), "sealed.v1.fixture");
          assert.equal(value(18), "sealed");
          checked = true;
          return new Response(Buffer.from([2, 0, 0, 0, 2, 123, 125]));
        },
      },
    );
    assert.equal(response.status, 200);
    assert.equal(checked, true);
  } finally {
    await native.close();
  }
});
