import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { ProviderSession } from "../src/session.js";

const completed = (id: string, text = "fixture answer") => ({
  type: "response.completed",
  response: {
    id,
    object: "response",
    status: "completed",
    model: "fixture",
    output: [
      {
        type: "message",
        id: `msg_${id}`,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  },
});
function answer(socket: WebSocket, id: string) {
  socket.send(
    JSON.stringify({
      type: "response.created",
      response: { id, status: "in_progress", output: [] },
    }),
  );
  socket.send(
    JSON.stringify({
      type: "response.output_text.delta",
      item_id: `msg_${id}`,
      output_index: 0,
      content_index: 0,
      delta: "fixture answer",
    }),
  );
  socket.send(JSON.stringify(completed(id)));
}
async function fixture(
  provider: "codex" | "xai",
  options: { reject?: number; message?: (socket: WebSocket, body: any, turn: number) => void } = {},
) {
  let upgrades = 0,
    httpCalls = 0,
    messages = 0,
    connections = 0;
  const requests: any[] = [];
  const tcp = new Set<Socket>();
  const server = createServer((request, response) => {
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [] }));
      return;
    }
    httpCalls++;
    request.resume();
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify(completed(`http_${httpCalls}`))}\n\n`);
  });
  server.on("connection", (socket) => {
    tcp.add(socket);
    socket.on("close", () => tcp.delete(socket));
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    upgrades++;
    if (options.reject) {
      const retry = options.reject === 429 ? "Retry-After: 120\r\n" : "";
      socket.end(
        `HTTP/1.1 ${options.reject} Fixture\r\n${retry}Content-Length: 0\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, request));
  });
  sockets.on("connection", (socket, request) => {
    connections++;
    assert.equal(request.url, "/v1/responses");
    assert.equal(request.headers.authorization, "Bearer fixture");
    socket.on("message", (data) => {
      const body = JSON.parse(data.toString());
      requests.push(body);
      messages++;
      if (options.message) options.message(socket, body, messages);
      else answer(socket, `ws_${messages}`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseURL = `http://127.0.0.1:${address.port}/v1`;
  // xAI does not expose a public connect baseURL override. An unexpired synthetic
  // OAuth state redirects only the native fixture path and avoids real auth calls.
  const session = new ProviderSession({
    replay: false,
    state: JSON.stringify({
      version: 1,
      provider,
      authenticatedAt: null,
      credentials:
        provider === "codex"
          ? { apiKey: "fixture", baseURL }
          : { accessToken: "fixture", expiresAt: Date.now() + 3_600_000, baseURL },
    }),
  });
  return {
    session,
    sockets,
    requests,
    counts: () => ({ upgrades, httpCalls, messages, connections }),
    async sdk(transport: "auto" | "websocket" = "auto", streamRetries = 0) {
      const result = await session.createSDK({
        conversationId: "managed-integration",
        responsesTransport: transport,
        timeout: 5000,
        maxRetries: 0,
        streamRetries,
      });
      return result;
    },
    async close() {
      await session.close();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      for (const socket of tcp) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

for (const provider of ["codex", "xai"] as const) {
  test(
    `${provider}: public managed SDK reuses sockets and reconnects after idle disconnect`,
    { timeout: 20_000 },
    async () => {
      const f = await fixture(provider);
      try {
        const sdk = await f.sdk();
        const first = await sdk.responses.create({ model: "fixture", input: "first turn" });
        assert.equal(first.output_text, "fixture answer");
        const second = await sdk.chat.completions.create({
          model: "fixture",
          messages: [{ role: "user", content: "second turn" }],
        });
        assert.equal(second.choices[0]?.message.content, "fixture answer");
        assert.deepEqual(f.counts(), { upgrades: 1, connections: 1, messages: 2, httpCalls: 0 });
        const socket = [...f.sockets.clients][0]!;
        const closed = once(socket, "close");
        socket.close();
        await closed;
        const result = await sdk.responses.create({ model: "fixture", input: "after idle close" });
        assert.equal(result.output_text, "fixture answer");
        assert.deepEqual(f.counts(), { upgrades: 2, connections: 2, messages: 3, httpCalls: 0 });
      } finally {
        await f.close();
      }
    },
  );
  test(
    `${provider}: managed auto falls back once on unsupported upgrade; websocket mode does not`,
    { timeout: 20_000 },
    async () => {
      for (const mode of ["auto", "websocket"] as const) {
        const f = await fixture(provider, { reject: 426 });
        try {
          const sdk = await f.sdk(mode);
          const call = () => sdk.responses.create({ model: "fixture", input: "fallback" });
          if (mode === "auto") assert.equal((await call()).output_text, "fixture answer");
          else await assert.rejects(call);
          assert.equal(f.counts().upgrades, 1);
          assert.equal(f.counts().httpCalls, mode === "auto" ? 1 : 0);
          assert.equal(f.counts().messages, 0);
        } finally {
          await f.close();
        }
      }
    },
  );
  test(
    `${provider}: managed partial text does not fall back or replay when continuation is disabled`,
    { timeout: 15_000 },
    async () => {
      const f = await fixture(provider, {
        message(socket) {
          socket.send(
            JSON.stringify({
              type: "response.created",
              response: { id: "partial", status: "in_progress", output: [] },
            }),
          );
          socket.send(
            JSON.stringify({
              type: "response.output_text.delta",
              item_id: "msg_partial",
              output_index: 0,
              content_index: 0,
              delta: "already emitted",
            }),
          );
          setTimeout(() => socket.terminate(), 30);
        },
      });
      try {
        const sdk = await f.sdk("auto", 0);
        let text = "";
        await assert.rejects(async () => {
          for await (const event of await sdk.responses.create({
            model: "fixture",
            input: "partial",
            stream: true,
          })) {
            if (event.type === "response.output_text.delta") text += event.delta;
          }
        });
        assert.equal(text, "already emitted");
        assert.equal(f.counts().messages, 1);
        assert.equal(f.counts().httpCalls, 0);
      } finally {
        await f.close();
      }
    },
  );
  test(
    `${provider}: managed auth and quota upgrade failures never fall back`,
    { timeout: 15_000 },
    async () => {
      for (const reject of [401, 429]) {
        const f = await fixture(provider, { reject });
        try {
          const sdk = await f.sdk();
          await assert.rejects(
            () => sdk.responses.create({ model: "fixture", input: "denied" }, { maxRetries: 1 }),
            (error: unknown) =>
              error instanceof Error &&
              "status" in error &&
              error.status === reject &&
              (reject !== 429 ||
                ("headers" in error &&
                  error.headers instanceof Headers &&
                  (error.headers.get("retry-after") === "120" ||
                    error.headers.get("x-should-retry") === "false"))),
          );
          assert.equal(f.counts().httpCalls, 0);
          assert.equal(f.counts().upgrades, 1);
          assert.equal(f.counts().messages, 0);
        } finally {
          await f.close();
        }
      }
    },
  );
  test(
    `${provider}: managed tool stream disconnect never replays the tool or falls back`,
    { timeout: 15_000 },
    async () => {
      const f = await fixture(provider, {
        message(socket) {
          socket.send(
            JSON.stringify({
              type: "response.created",
              response: { id: "tool", status: "in_progress", output: [] },
            }),
          );
          socket.send(
            JSON.stringify({
              type: "response.output_item.added",
              output_index: 0,
              item: {
                id: "fc",
                type: "function_call",
                call_id: "call_once",
                name: "mutate",
                arguments: "",
              },
            }),
          );
          socket.send(
            JSON.stringify({
              type: "response.function_call_arguments.delta",
              item_id: "fc",
              output_index: 0,
              delta: '{"value":1}',
            }),
          );
          setTimeout(() => socket.terminate(), 30);
        },
      });
      try {
        const sdk = await f.sdk("auto", 3);
        const seen: string[] = [];
        await assert.rejects(async () => {
          for await (const event of await sdk.responses.create({
            model: "fixture",
            input: "tool",
            stream: true,
            tools: [
              {
                type: "function",
                name: "mutate",
                parameters: {
                  type: "object",
                  properties: { value: { type: "integer" } },
                  required: ["value"],
                },
                strict: false,
              },
            ],
          }))
            seen.push(event.type);
        });
        assert.equal(f.counts().messages, 1);
        assert.equal(f.counts().httpCalls, 0);
        assert.equal(seen.filter((type) => type === "response.output_item.added").length, 1);
      } finally {
        await f.close();
      }
    },
  );
  test(
    `${provider}: cancelling managed request closes upstream and releases the next turn`,
    { timeout: 15_000 },
    async () => {
      const abort = new AbortController();
      let closed!: Promise<unknown>;
      const f = await fixture(provider, {
        message(socket, _body, turn) {
          if (turn !== 1) {
            answer(socket, "after_cancel");
            return;
          }
          closed = once(socket, "close");
          abort.abort();
        },
      });
      try {
        const sdk = await f.sdk();
        await assert.rejects(async () => {
          const stream = await sdk.responses.create(
            { model: "fixture", input: "cancel", stream: true },
            { signal: abort.signal },
          );
          for await (const _event of stream) {
            /* Observe cancellation after headers as well. */
          }
        });
        await Promise.race([
          closed,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("cancelled upstream stayed open")), 2000).unref(),
          ),
        ]);
        assert.equal(
          (await sdk.responses.create({ model: "fixture", input: "next" })).output_text,
          "fixture answer",
        );
        assert.equal(f.counts().messages, 2);
        assert.equal(f.counts().httpCalls, 0);
      } finally {
        await f.close();
      }
    },
  );
}

test(
  "managed Responses surfaces a terminal 429 without replaying the generation",
  { timeout: 6000 },
  async () => {
    const fixtureServer = await fixture("codex", {
      message(socket) {
        socket.send(
          JSON.stringify({
            type: "response.created",
            response: { id: "fixture", status: "in_progress", output: [] },
          }),
        );
        socket.send(JSON.stringify({ type: "response.output_text.delta", delta: "partial" }));
        socket.send(
          JSON.stringify({
            type: "error",
            status_code: 429,
            headers: { "Retry-After": "77" },
            error: { type: "rate_limit_error", message: "Fixture limit" },
          }),
        );
      },
    });
    try {
      const sdk = await fixtureServer.sdk();
      await assert.rejects(
        sdk.responses.create({ model: "fixture", input: "hello" }, { maxRetries: 1 }),
        (error: unknown) =>
          error instanceof Error &&
          "status" in error &&
          error.status === 429 &&
          "headers" in error &&
          error.headers instanceof Headers &&
          error.headers.get("retry-after") === "77" &&
          error.headers.get("x-should-retry") === "false",
      );
      assert.equal(fixtureServer.counts().messages, 1);
      assert.equal(fixtureServer.counts().httpCalls, 0);
    } finally {
      await fixtureServer.close();
    }
  },
);
