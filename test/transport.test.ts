import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { countedFetch, ownResponse } from "../src/transport.js";
import { normalizeResponsesResponse } from "../src/protocols/responses.js";
import { parseSSE } from "../src/protocols/sse.js";

const stats = () => ({ startedAt: new Date().toISOString(), requestsSent: 0, requestsFailed: 0 });
function deferredCleanup() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}
test("collecting completed open SSE does not count reader cleanup as failure", async () => {
  for (const contentType of [undefined, "application/json", "text/event-stream"]) {
    for (const type of ["response.completed", "response.incomplete", "response.failed"]) {
      const s = stats();
      const data = new TextEncoder().encode(
        `event: ${type}\ndata: ${JSON.stringify({ type, response: { id: "r", output: [], error: type === "response.failed" ? { message: "failed" } : undefined } })}\n\n`,
      );
      let cancelled = false;
      const fetch = countedFetch(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const byte of data) controller.enqueue(Uint8Array.of(byte));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: contentType ? { "content-type": contentType } : {} },
          ),
        s,
      );
      const response = await normalizeResponsesResponse(
        await fetch("https://upstream.invalid"),
        undefined,
        true,
      );
      assert.equal(response.status, type === "response.failed" ? 502 : 200);
      assert.equal(cancelled, true);
      assert.equal(s.requestsSent, 1);
      assert.equal(s.requestsFailed, type === "response.failed" ? 1 : 0);
    }
  }
});
test("a terminal SSE result does not wait for upstream cancellation to finish", async () => {
  const cancellation = deferredCleanup();
  let cancelled = 0;
  const bytes = new TextEncoder().encode(
    'data: {"type":"response.completed","response":{"id":"r","output":[]}}\n\n',
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      cancelled++;
      return cancellation.promise;
    },
  });
  try {
    const response = await Promise.race([
      normalizeResponsesResponse(new Response(stream)),
      delay(250, null),
    ]);
    assert.ok(response, "completed response waited for upstream cleanup");
    assert.equal((await response.json()).id, "r");
    assert.equal(cancelled, 1);
    assert.equal(stream.locked, false);
  } finally {
    cancellation.resolve();
  }
});
test("SSE abort rejects a pending read even when cancellation never settles", async () => {
  const stop = new AbortController();
  const cancellation = deferredCleanup();
  const source = new ReadableStream<Uint8Array>({ cancel: () => cancellation.promise });
  const next = parseSSE(source, stop.signal).next();
  stop.abort();
  try {
    await assert.rejects(Promise.race([next, delay(250, null)]), { name: "AbortError" });
    assert.equal(source.locked, false);
  } finally {
    cancellation.resolve();
  }
});
test("SSE abort rejects before delivering another event from the same chunk", async () => {
  const stop = new AbortController();
  const source = new Response("data: first\n\ndata: second\n\n").body!;
  const events = parseSSE(source, stop.signal);
  try {
    assert.deepEqual((await events.next()).value, { event: "message", data: "first" });
    stop.abort();
    await assert.rejects(events.next(), { name: "AbortError" });
  } finally {
    await events.return(undefined);
  }
});
test("Responses prefix detection handles an already-aborted signal without awaiting cleanup", async () => {
  const stop = new AbortController();
  stop.abort();
  const cancellation = deferredCleanup();
  const source = new ReadableStream<Uint8Array>({ cancel: () => cancellation.promise });
  try {
    await assert.rejects(
      Promise.race([
        normalizeResponsesResponse(new Response(source), stop.signal),
        delay(250, null),
      ]),
      { name: "AbortError" },
    );
    assert.equal(source.locked, false);
  } finally {
    cancellation.resolve();
  }
});
test("counts HTTP, network and SSE errors once per attempt", async () => {
  const s = stats();
  const http = countedFetch(async () => new Response("failure", { status: 503 }), s);
  await (await http("https://upstream.invalid")).text();
  const network = countedFetch(async () => {
    throw new TypeError("network");
  }, s);
  await assert.rejects(network("https://upstream.invalid"));
  const stream = countedFetch(
    async () =>
      new Response('event: error\ndata: {"error":{"message":"failed"}}\n\n', {
        headers: { "content-type": "text/event-stream" },
      }),
    s,
  );
  await (await stream("https://upstream.invalid")).text();
  assert.equal(s.requestsSent, 3);
  assert.equal(s.requestsFailed, 3);
});
test("stream read failure and caller cancellation count once", async () => {
  const s = stats();
  const fetch = countedFetch(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("broken stream"));
          },
        }),
      ),
    s,
  );
  await assert.rejects((await fetch("https://upstream.invalid")).text());
  const cancelFetch = countedFetch(
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array([1]));
          },
        }),
      ),
    s,
  );
  const response = await cancelFetch("https://upstream.invalid");
  await response.body!.cancel();
  assert.equal(s.requestsFailed, 2);
});
test("successful stream and aborted stream ownership", async () => {
  const s = stats();
  const success = countedFetch(async () => new Response("ok"), s);
  assert.equal(await (await success("https://upstream.invalid")).text(), "ok");
  assert.equal(s.requestsFailed, 0);
  const controller = new AbortController();
  const hanging = countedFetch(async () => new Response(new ReadableStream()), s);
  const response = await hanging("https://upstream.invalid", { signal: controller.signal });
  controller.abort();
  await response.body!.cancel();
  assert.equal(s.requestsFailed, 1);
});

test("cancelling an owned response during a pending read is not a provider failure", async () => {
  let failures = 0,
    finished = 0;
  const source = new Response(
    new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) }),
  );
  const response = ownResponse(
    source,
    () => {
      finished++;
    },
    new AbortController().signal,
    () => {
      failures++;
    },
  );
  const reader = response.body!.getReader();
  const pending = reader.read();
  await reader.cancel();
  assert.equal((await pending).done, true);
  assert.equal(finished, 1);
  assert.equal(failures, 0);
});
