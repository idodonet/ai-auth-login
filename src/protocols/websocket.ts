import WebSocket from "ws";
import { NativeTransport } from "../native.js";
import { retryAfterSeconds } from "../http.js";
import { fail, ok } from "../result.js";
import type { ProviderContext } from "../providers/contract.js";
import type { Result } from "../types.js";

export async function connectResponsesSocket(
  base: string,
  headers: Headers,
  signal: AbortSignal,
  connection?: ProviderContext["websocketConnection"],
  provider?: "codex" | "xai",
): Promise<Result<WebSocket>> {
  if (signal.aborted) return fail("cancelled", "WebSocket connection cancelled.");
  const url = new URL(`${base}/responses`);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  const owned = connection ? undefined : new NativeTransport();
  const connect = connection ?? owned!.websocketConnection.bind(owned);
  const socket = new WebSocket(url, {
    headers: Object.fromEntries(headers),
    createConnection: () => connect(url.toString(), headers, signal, provider),
    perMessageDeflate: false,
    autoPong: false, // The Go upstream handler owns automatic keepalive replies.
    handshakeTimeout: 30000,
    followRedirects: false,
    maxPayload: 0,
  });
  const abort = () => socket.terminate();
  signal.addEventListener("abort", abort, { once: true });
  socket.once("close", () => {
    signal.removeEventListener("abort", abort);
    void owned?.close();
  });
  // Session cancellation can emit an error after a caller has removed its listeners.
  socket.on("error", () => {});
  return new Promise((resolve) => {
    socket.once("open", () => resolve(ok(socket)));
    socket.once("error", () =>
      resolve(
        fail(
          signal.aborted ? "cancelled" : "network-error",
          "Responses WebSocket connection failed.",
          !signal.aborted,
        ),
      ),
    );
    socket.once("unexpected-response", (_request, response) => {
      const status = response.statusCode;
      const headers = new Headers();
      for (const name of ["retry-after", "retry-after-ms"]) {
        const value = response.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const retryAfter = retryAfterSeconds(headers);
      resolve({
        ok: false,
        error: {
          code:
            status === 401 || status === 403
              ? "auth-required"
              : status === 404 || status === 405
                ? "unsupported"
                : status === 429
                  ? "rate-limited"
                  : "provider-error",
          message: "Responses WebSocket upgrade rejected.",
          retryable: status === 429,
          ...(status === undefined ? {} : { status }),
          ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
        },
      });
      response.resume();
      socket.terminate();
    });
    socket.once("close", () =>
      resolve(
        fail(
          signal.aborted ? "cancelled" : "network-error",
          "Responses WebSocket closed before opening.",
        ),
      ),
    );
  });
}
