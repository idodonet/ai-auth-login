import test from "node:test";
import assert from "node:assert/strict";
import { quotaJSON } from "../src/providers/quota.js";

test("quota deadline bounds an uncooperative fetch and releases its late response", async (t) => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 15000);
    return timeout.signal;
  });
  let release!: (response: Response) => void;
  const pending = quotaJSON(
    {
      signal: new AbortController().signal,
      fetch: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    },
    "https://example.test/quota",
    {},
  );
  timeout.abort(new DOMException("Timed out", "TimeoutError"));
  const result = await pending;
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, "network-error");
    assert.equal(result.error.retryable, true);
  }
  let cancelled = false;
  release(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, true);
});

test("quota deadline cancels a stalled body rather than awaiting JSON forever", async (t) => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  let cancelled = false;
  let ready!: () => void;
  const reading = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const pending = quotaJSON(
    {
      signal: new AbortController().signal,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              ready();
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    },
    "https://example.test/quota",
    {},
  );
  await reading;
  await new Promise((resolve) => setImmediate(resolve));
  timeout.abort(new DOMException("Timed out", "TimeoutError"));
  const result = await pending;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "network-error");
  assert.equal(cancelled, true);
});

test("quota failures expose HTTP status but never the body", async () => {
  const result = await quotaJSON(
    {
      signal: new AbortController().signal,
      fetch: async () => new Response("private billing information", { status: 403 }),
    },
    "https://example.test/quota",
    {},
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.status, 403);
    assert.equal(result.error.code, "auth-required");
    assert.equal(result.error.message.includes("private"), false);
  }
});
