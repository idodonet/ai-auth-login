import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Duplex, PassThrough, Readable } from "node:stream";
import { existsSync } from "node:fs";
import type { CredentialState } from "./providers/contract.js";
import { ownResponse } from "./transport.js";
import { encodeSSE, parseSSE, streamSSE } from "./protocols/sse.js";
import { executeChat, normalizeResponsesResponse } from "./protocols/responses.js";
import { requestBody } from "./protocols/openai.js";

interface Continuity {
  identity: string;
  session: string;
  message: string;
  request: string;
  prompt: string;
  date: string;
}
interface Metadata {
  continuity?: Continuity;
  status: number;
  headers?: [string, string][];
  url?: string;
  error?: string;
  stream?: boolean;
  aliases?: Record<string, string>;
}
export interface PreparedRequest extends Metadata {
  body: Uint8Array;
}
export interface PreparedClaude extends PreparedRequest {
  complete?(message: string, request: string): void;
}
class NativeHelperError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
/** A rejected payload is an HTTP error, not a transport disconnect. */
export class NativeProtocolError extends NativeHelperError {}
export class NativePreparationError extends NativeProtocolError {}
export interface PreparedAntigravityInteractions {
  body: Record<string, any>;
  upstreamStream: boolean;
}
const frameLimit = 64 * 1024;
function binaryPath(): string {
  const name = `${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
  const candidates = [
    new URL(`../native/bin/${name}`, import.meta.url),
    new URL(`../../native/bin/${name}`, import.meta.url),
  ];
  // SSR bundlers may relocate this module while leaving the installed package intact.
  try {
    candidates.push(new URL(`../native/bin/${name}`, import.meta.resolve("ai-auth-login")));
  } catch {}
  for (const candidate of candidates) {
    const path = fileURLToPath(candidate);
    if (existsSync(path)) return path;
  }
  throw new Error(
    `Native CLIProxyAPI helper missing for ${process.platform}/${process.arch}; run npm run build:native.`,
  );
}
class Worker {
  readonly child: ChildProcessWithoutNullStreams;
  private iterator: AsyncIterator<Buffer>;
  private buffered = Buffer.alloc(0);
  dead = false;
  constructor() {
    this.child = spawn(binaryPath(), [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.iterator = this.child.stdout[Symbol.asyncIterator]();
    this.child.stderr.resume(); // Upstream logging is disabled; never forward account data to the console.
    this.child.stdin.on("error", () => this.destroy());
    this.child.on("error", () => {
      this.dead = true;
    });
    this.child.on("exit", () => {
      this.dead = true;
    });
  }
  reference(active: boolean) {
    this.child[active ? "ref" : "unref"]();
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      const handle = stream as unknown as { ref?(): void; unref?(): void };
      if (active) handle.ref?.();
      else handle.unref?.();
    }
  }
  destroy() {
    if (this.dead) return;
    this.dead = true;
    this.child.kill("SIGKILL");
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }
  async write(data: Uint8Array) {
    if (this.dead) throw new TypeError("Native transport closed");
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(data, (error) => (error ? reject(error) : resolve()));
    });
  }
  async frame(data: Uint8Array) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    await this.write(length);
    if (data.length) await this.write(data);
  }
  async read(length: number): Promise<Buffer> {
    while (this.buffered.length < length) {
      const part = await this.iterator.next();
      if (part.done)
        throw new TypeError("Native transport ended before completion", {
          cause: { code: "ERR_STREAM_PREMATURE_CLOSE" },
        });
      this.buffered = Buffer.concat([this.buffered, part.value]);
    }
    const result = this.buffered.subarray(0, length);
    this.buffered = this.buffered.subarray(length);
    return result;
  }
  async metadata(): Promise<Metadata> {
    while (!this.buffered.includes(10)) {
      if (this.buffered.length > 1024 * 1024) throw new TypeError("Oversized native metadata");
      const part = await this.iterator.next();
      if (part.done) throw new TypeError("Native helper exited before response headers");
      this.buffered = Buffer.concat([this.buffered, part.value]);
    }
    const end = this.buffered.indexOf(10);
    const metadata = JSON.parse(this.buffered.subarray(0, end).toString()) as Metadata;
    this.buffered = this.buffered.subarray(end + 1);
    if (metadata.error) throw new NativeHelperError(metadata.error, metadata.status);
    return metadata;
  }
}

/** Session-owned workers reuse the upstream Go TLS pools. IPC is private stdio, not a server. */
export class NativeTransport {
  private managed = new Map<
    string,
    {
      transport: NativeTransport;
      tail: Promise<void>;
      pending: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  async executeManaged(
    request: Request,
    state: CredentialState,
    session: string,
    fallback: boolean,
  ): Promise<Response> {
    if (this.closed) throw new Error("Native transport is closed");
    let entry = this.managed.get(session);
    if (!entry) {
      if (this.managed.size >= 32) {
        const idle = [...this.managed].find(([, value]) => !value.pending);
        if (!idle) throw new NativeProtocolError("Too many active managed conversations", 429);
        clearTimeout(idle[1].timer);
        void idle[1].transport.close();
        this.managed.delete(idle[0]);
      }
      entry = { transport: new NativeTransport(), tail: Promise.resolve(), pending: 0 };
      this.managed.set(session, entry);
    }
    clearTimeout(entry.timer);
    const selected = entry;
    selected.pending++;
    const previous = selected.tail;
    let unlock!: () => void;
    const held = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    selected.tail = previous.then(() => held);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      selected.pending--;
      unlock();
      if (!selected.pending && !this.closed) {
        selected.timer = setTimeout(() => {
          if (this.managed.get(session) !== selected || selected.pending) return;
          this.managed.delete(session);
          void selected.transport.close();
        }, 300_000).unref();
      }
    };
    let abort!: () => void;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          abort = () => reject(request.signal.reason);
          request.signal.addEventListener("abort", abort, { once: true });
          if (request.signal.aborted) abort();
        }),
      ]);
      request.signal.removeEventListener("abort", abort);
      request.signal.throwIfAborted();
      const cancellation = new AbortController();
      const input = new Request(request, {
        signal: AbortSignal.any([request.signal, cancellation.signal]),
      });
      const { response } = await selected.transport.exchange(
        {
          operation: "managed-responses",
          provider: state.provider,
          credentials: state.credentials,
          session,
          fallback,
          url: new URL(request.url).pathname,
          headers: [...request.headers],
        },
        input,
        release,
      );
      if (!response.ok || !response.body) return ownResponse(response, release, request.signal);
      const source = parseSSE(response.body, input.signal);
      async function* events() {
        try {
          for (;;) {
            const next = await source.next();
            if (next.done) return;
            const event = next.value;
            if (event.data === "[DONE]")
              throw new Error("Upstream Responses stream ended before completion");
            const value = JSON.parse(event.data);
            if (value.type === "response.done") value.type = "response.completed";
            if (
              ["response.completed", "response.incomplete", "response.done"].includes(value.type)
            ) {
              // Finish the IPC response before exposing completion. Otherwise
              // a caller stopping at that event can destroy the reusable socket.
              let ending = await source.next();
              if (!ending.done && ending.value.data === "[DONE]") ending = await source.next();
              if (!ending.done) throw new Error("Unexpected managed event after completion");
            }
            yield encodeSSE(event.event === "message" ? undefined : event.event, value);
          }
        } finally {
          await source.return(undefined);
        }
      }
      return ownResponse(
        streamSSE(events(), response, () => cancellation.abort()),
        release,
        request.signal,
      );
    } catch (error) {
      // A cancelled waiter must not let the next turn overtake the active turn.
      void previous.then(release);
      throw error;
    } finally {
      request.signal.removeEventListener("abort", abort);
    }
  }
  private workers = new Set<Worker>();
  private dedicatedWorkers = new Set<Worker>();
  private idle: Worker[] = [];
  private waiters: Array<() => void> = [];
  private closed = false;
  private sequence = 0;
  private continuities = new Map<
    string,
    { value: Continuity; sequence: number; expires: number }
  >();
  private async acquire(signal: AbortSignal): Promise<Worker> {
    while (true) {
      signal.throwIfAborted();
      if (this.closed) throw new Error("Native transport is closed");
      const ready = this.idle.pop();
      if (ready) {
        if (ready.dead) {
          this.workers.delete(ready);
          continue;
        }
        ready.reference(true);
        return ready;
      }
      if (this.workers.size < 8) {
        const worker = new Worker();
        this.workers.add(worker);
        const retire = () => {
          // A caller may leave the failed response unread. Process death must
          // still free capacity without waiting for that reader to release it.
          if (!this.workers.delete(worker)) return;
          this.idle = this.idle.filter((value) => value !== worker);
          this.waiters.shift()?.();
        };
        worker.child.once("exit", retire);
        worker.child.once("error", retire);
        return worker;
      }
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiters = this.waiters.filter((value) => value !== wake);
          reject(signal.reason);
        };
        this.waiters.push(wake);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
  }
  private release(worker: Worker) {
    if (worker.dead || this.closed) {
      worker.destroy();
      this.workers.delete(worker);
    } else {
      worker.reference(false);
      this.idle.push(worker);
    }
    this.waiters.shift()?.();
  }
  private async exchange(
    command: object,
    request: Request,
    onRelease?: () => void,
  ): Promise<{ response: Response; metadata: Metadata }> {
    const operation = (command as { operation?: string }).operation;
    const dedicated =
      operation === "credential-lock" ||
      operation === "websocket" ||
      operation === "translate-antigravity-interactions" ||
      operation === "translate-responses";
    if (this.closed) throw new Error("Native transport is closed");
    const worker = dedicated ? new Worker() : await this.acquire(request.signal);
    if (dedicated) this.dedicatedWorkers.add(worker);
    let released = false;
    const reader = request.body?.getReader();
    const release = (destroy = false) => {
      if (released) return;
      released = true;
      request.signal.removeEventListener("abort", abort);
      worker.child.removeListener("exit", exited);
      worker.child.removeListener("error", exited);
      if (destroy) worker.destroy();
      if (dedicated) {
        worker.destroy();
        this.dedicatedWorkers.delete(worker);
      } else this.release(worker);
      onRelease?.();
    };
    const exited = () => {
      void reader?.cancel(new TypeError("Native helper exited")).catch(() => {});
      release(true);
    };
    const abort = () => {
      void reader?.cancel(request.signal.reason).catch(() => {});
      release(true);
    };
    request.signal.addEventListener("abort", abort, { once: true });
    worker.child.once("exit", exited);
    worker.child.once("error", exited);
    if (request.signal.aborted) abort();
    const writing = (async () => {
      await worker.write(Buffer.from(JSON.stringify(command) + "\n"));
      if (reader)
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          for (let start = 0; start < part.value.length; start += frameLimit)
            await worker.frame(part.value.subarray(start, start + frameLimit));
        }
      await worker.frame(new Uint8Array());
    })();
    void writing.catch(() => release(true));
    try {
      const metadata = await worker.metadata();
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              request.signal.throwIfAborted();
              const length = (await worker.read(4)).readUInt32BE();
              if (length > frameLimit) throw new TypeError("Native response stream failed");
              if (!length) {
                void reader?.cancel().catch(() => {});
                await writing;
                release();
                controller.close();
              } else controller.enqueue(await worker.read(length));
            } catch (error) {
              release(true);
              controller.error(request.signal.aborted ? request.signal.reason : error);
            }
          },
          cancel(reason) {
            release(true);
            void reader?.cancel(reason).catch(() => {});
          },
        },
        { highWaterMark: 0 },
      );
      const noBody = request.method === "HEAD" || [204, 205, 304].includes(metadata.status);
      if (noBody) await new Response(body).arrayBuffer();
      const response = new Response(noBody ? null : body, {
        status: metadata.status,
        headers: metadata.headers,
      });
      Object.defineProperty(response, "url", { value: metadata.url ?? request.url });
      return { response, metadata };
    } catch (error) {
      void reader?.cancel(error).catch(() => {});
      release(true);
      if (request.signal.aborted) throw request.signal.reason;
      if (
        error instanceof NativeHelperError &&
        ["prepare-claude", "prepare-body", "clean-antigravity"].includes(
          (command as { operation: string }).operation,
        )
      )
        throw new NativePreparationError(error.message, error.status);
      if (
        error instanceof NativeHelperError &&
        ["translate-antigravity-interactions", "translate-responses"].includes(operation ?? "")
      )
        throw new NativeProtocolError(error.message, error.status);
      throw error;
    }
  }
  async acquireCredentialLock(
    path: string,
    pollMs: number,
    signal: AbortSignal,
    onExit: () => void,
  ) {
    // The dedicated worker holds the OS lock until its stdin closes or it exits.
    // Leave its response unread and let the lease's abort signal retire the worker.
    await this.exchange(
      { operation: "credential-lock", url: path, pollMs },
      new Request("https://native.invalid/credential-lock", { signal }),
      onExit,
    );
  }
  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const supplied = init?.body;
    if (typeof supplied === "string" || supplied instanceof URLSearchParams)
      headers.set("content-length", String(Buffer.byteLength(String(supplied))));
    else if (supplied instanceof Uint8Array || supplied instanceof ArrayBuffer)
      headers.set("content-length", String(supplied.byteLength));
    else if (supplied instanceof Blob) headers.set("content-length", String(supplied.size));
    let request = new Request(input, { ...init, headers });
    for (let redirects = 0; ; redirects++) {
      const preserved = (init as (RequestInit & { wireHeaders?: [string, string][] }) | undefined)
        ?.wireHeaders;
      const wire = preserved ? [...preserved] : [...request.headers];
      if (
        preserved &&
        request.headers.has("content-length") &&
        !wire.some(([key]) => key.toLowerCase() === "content-length")
      )
        wire.push(["Content-Length", request.headers.get("content-length")!]);
      const { response } = await this.exchange(
        {
          operation: "http",
          url: request.url,
          method: request.method,
          headers: wire,
          wire: !!preserved,
          hasBody: !!request.body,
          redirect: request.redirect,
        },
        request,
      );
      if (
        ![301, 302, 303, 307, 308].includes(response.status) ||
        !response.headers.has("location") ||
        request.redirect === "manual"
      )
        return response;
      await response.body?.cancel();
      if (request.redirect === "error") throw new TypeError("Unexpected HTTP redirect");
      if (redirects >= 10) throw new TypeError("Too many HTTP redirects");
      const target = new URL(response.headers.get("location")!, request.url);
      const next = new Headers(request.headers);
      if (target.origin !== new URL(request.url).origin)
        for (const key of ["authorization", "cookie", "x-api-key", "x-goog-api-key", "api-key"])
          next.delete(key);
      let method = request.method;
      if (response.status === 303 || ([301, 302].includes(response.status) && method === "POST")) {
        method = method === "HEAD" ? "HEAD" : "GET";
        next.delete("content-type");
        next.delete("content-length");
      } else if (request.body)
        throw new TypeError("Cannot replay a consumed streaming request body");
      request = new Request(target, {
        method,
        headers: next,
        signal: request.signal,
        redirect: request.redirect,
      });
      init = undefined;
    }
  };
  websocketConnection(
    url: string,
    headers: Headers,
    signal: AbortSignal,
    provider?: "codex" | "xai",
  ): Duplex {
    const outbound = new PassThrough({ highWaterMark: frameLimit });
    const inbound = new PassThrough({ highWaterMark: frameLimit });
    const connection = Duplex.from({ readable: inbound, writable: outbound });
    // Node's HTTP upgrade client also uses net.Socket timeout methods on a custom Duplex.
    let timer: ReturnType<typeof setTimeout> | undefined;
    Object.assign(connection, {
      setTimeout(milliseconds: number, callback?: () => void) {
        clearTimeout(timer);
        if (callback) connection.once("timeout", callback);
        if (milliseconds)
          timer = setTimeout(() => connection.emit("timeout"), milliseconds).unref();
        return connection;
      },
      setNoDelay() {
        return connection;
      },
      setKeepAlive() {
        return connection;
      },
      destroySoon() {
        connection.end();
      },
    });
    connection.once("close", () => clearTimeout(timer));
    const cancellation = new AbortController();
    const combined = AbortSignal.any([signal, cancellation.signal]);
    connection.once("close", () => cancellation.abort());
    const request = new Request("https://native.invalid/websocket", {
      method: "POST",
      body: Readable.toWeb(outbound),
      duplex: "half",
      signal: combined,
    } as RequestInit);
    void this.exchange(
      {
        operation: "websocket",
        url,
        headers: [...headers],
        provider: provider ?? (new URL(url).hostname === "api.x.ai" ? "xai" : "codex"),
      },
      request,
    )
      .then(({ response }) => {
        const reader = Readable.fromWeb(
          response.body! as import("node:stream/web").ReadableStream<Uint8Array>,
        );
        reader.on("error", (error) => connection.destroy(error));
        reader.pipe(inbound);
        connection.once("close", () => reader.destroy());
      })
      .catch((error) =>
        connection.destroy(error instanceof Error ? error : new Error("Native WebSocket closed")),
      );
    return connection;
  }
  async prepareClaude(
    body: object,
    state: CredentialState,
    incoming: Headers,
    count: boolean,
    native: boolean,
    signal: AbortSignal,
    chat = false,
  ): Promise<PreparedClaude> {
    const sequence = ++this.sequence;
    for (const [key, entry] of this.continuities)
      if (entry.expires < Date.now()) this.continuities.delete(key);
    const request = new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
    const { response, metadata } = await this.exchange(
      {
        operation: "prepare-claude",
        url: chat ? "chat" : "",
        credentials: state.credentials,
        headers: [...incoming],
        count,
        native,
        continuities: [...this.continuities.values()].map((entry) => entry.value),
      },
      request,
    );
    return {
      ...metadata,
      body: new Uint8Array(await response.arrayBuffer()),
      complete: (message, request) => {
        const previous = metadata.continuity;
        if (this.closed || !previous?.session || !message) return;
        const key = previous.identity + "\0" + previous.session;
        if ((this.continuities.get(key)?.sequence ?? 0) > sequence) return;
        this.continuities.delete(key);
        this.continuities.set(key, {
          value: { ...previous, message, request },
          sequence,
          expires: Date.now() + 3_600_000,
        });
        if (this.continuities.size > 128)
          this.continuities.delete(this.continuities.keys().next().value!);
      },
    };
  }
  async responsesHTTP(
    request: Request,
    state: CredentialState,
    fetch: typeof globalThis.fetch,
  ): Promise<Response> {
    const path = new URL(request.url).pathname;
    const send = async (original: Record<string, any>, signal: AbortSignal, source = path) => {
      const { response: prepared, metadata } = await this.exchange(
        {
          operation: "prepare-body",
          provider: state.provider,
          session:
            request.headers.get("session-id") ??
            request.headers.get("session_id") ??
            request.headers.get("x-grok-conv-id") ??
            "",
          credentials: state.credentials,
          headers: [...request.headers],
          url: source,
        },
        new Request("https://native.invalid/prepare", {
          method: "POST",
          body: JSON.stringify(original),
          signal,
        }),
      );
      const body = await prepared.text();
      const upstream = await fetch(metadata.url!, {
        method: "POST",
        headers: metadata.headers,
        wireHeaders: metadata.headers,
        body,
        signal,
        redirect: "error",
      } as RequestInit);
      if (!upstream.ok || source.endsWith("/compact")) return upstream;
      let response = upstream;
      if (
        upstream.headers.get("content-type")?.includes("application/json") &&
        !["vertex", "claude"].includes(state.provider) &&
        !(
          ["kimi", "kimi-ai"].includes(state.provider) &&
          original.input?.some?.((item: any) => item?.type === "compaction_trigger")
        ) &&
        !new URL(metadata.url!).pathname.endsWith("/responses/compact")
      ) {
        const value = (await upstream.json()) as Record<string, any>;
        if (
          !value ||
          !Array.isArray(value.output) ||
          !["completed", "incomplete"].includes(value.status) ||
          value.error
        )
          return Response.json(
            { error: value?.error ?? { message: "Invalid upstream Responses completion" } },
            { status: 502 },
          );
        const headers = new Headers(upstream.headers);
        headers.set("content-type", "text/event-stream");
        response = new Response(
          Buffer.from(
            encodeSSE(undefined, {
              type: value.status === "incomplete" ? "response.incomplete" : "response.completed",
              response: value,
            }),
          ),
          { headers },
        );
      }
      const translated = await this.translateResponses(
        original,
        source,
        state,
        request.headers,
        response,
        signal,
      );
      return original.stream ? translated : normalizeResponsesResponse(translated, signal, true);
    };
    if (path === "/v1/chat/completions")
      return executeChat(
        request,
        (body, signal) => send(body, signal, "/v1/responses"),
        (body, signal) => send(body, signal),
      );
    const original = await requestBody(request);
    if (original instanceof Response) return original;
    if (path.endsWith("/compact") && original.stream)
      return Response.json(
        { error: { message: "Compaction does not support streaming" } },
        { status: 400 },
      );
    return send(original, request.signal);
  }
  async prepareDevin(
    body: object,
    state: CredentialState,
    signal: AbortSignal,
  ): Promise<PreparedRequest> {
    const { response, metadata } = await this.exchange(
      { operation: "prepare-body", provider: "devin", credentials: state.credentials },
      new Request("https://native.invalid/prepare", {
        method: "POST",
        body: JSON.stringify(body),
        signal,
      }),
    );
    return { ...metadata, body: new Uint8Array(await response.arrayBuffer()) };
  }
  private async translateResponses(
    original: Record<string, any>,
    path: string,
    state: CredentialState,
    incoming: Headers,
    upstream: Response,
    signal: AbortSignal,
  ): Promise<Response> {
    if (!upstream.body) throw new NativeProtocolError("Empty Responses stream", 502);
    const cancellation = new AbortController();
    signal = AbortSignal.any([signal, cancellation.signal]);
    const prefix = Buffer.from(JSON.stringify(original));
    if (prefix.length > 256 * 1024 * 1024) {
      await upstream.body.cancel();
      throw new NativePreparationError("Translation context exceeds 256 MiB", 413);
    }
    const length = Buffer.alloc(4);
    length.writeUInt32BE(prefix.length);
    const source = upstream.body.getReader();
    let sourceFailure: unknown;
    // Preserve a bounded amount of already-received output while the translator
    // starts. A failed Web Stream otherwise discards queued tool events. Deliver
    // those bytes before EOF so protocol validation can report truncation safely.
    const buffered = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const chunk = await source.read();
            if (chunk.done) {
              source.releaseLock();
              controller.close();
            } else controller.enqueue(chunk.value);
          } catch (error) {
            sourceFailure = error;
            source.releaseLock();
            controller.close();
          }
        },
        async cancel(reason) {
          await source.cancel(reason).catch(() => {});
          source.releaseLock();
        },
      },
      { highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength },
    );
    const reader = buffered.getReader();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(length);
        controller.enqueue(prefix);
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(chunk.value);
        } catch (error) {
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
        reader.releaseLock();
      },
    });
    const { response } = await this.exchange(
      {
        operation: "translate-responses",
        method: upstream.headers.get("content-type")?.includes("application/json") ? "json" : "sse",
        provider: state.provider,
        session:
          incoming.get("session-id") ??
          incoming.get("session_id") ??
          incoming.get("x-grok-conv-id") ??
          "",
        credentials: state.credentials,
        url: path,
        headers: [...incoming],
      },
      new Request("https://native.invalid/translate", {
        method: "POST",
        body,
        signal,
        duplex: "half",
      } as RequestInit),
    ).catch((error) => {
      signal.throwIfAborted();
      throw sourceFailure ?? error;
    });
    const headers = new Headers(upstream.headers);
    for (const key of ["content-length", "content-encoding", "transfer-encoding"])
      headers.delete(key);
    headers.set("content-type", "text/event-stream");
    async function* events() {
      try {
        for await (const event of parseSSE(response.body!, signal)) {
          if (!event.data || event.data === "[DONE]") continue;
          const value = JSON.parse(event.data);
          if (value.type === "response.done") value.type = "response.completed";
          yield encodeSSE(event.event === "message" ? undefined : event.event, value);
          if (
            ["response.completed", "response.incomplete", "response.failed", "error"].includes(
              value.type,
            )
          )
            return;
        }
      } catch (error) {
        signal.throwIfAborted();
        throw sourceFailure ?? error;
      }
      throw sourceFailure ?? new Error("Upstream Responses stream ended before completion");
    }
    return streamSSE(events(), new Response(null, { status: response.status, headers }), () =>
      cancellation.abort(),
    );
  }
  async codexModels(plan: string, signal: AbortSignal, refresh: boolean) {
    const { response } = await this.exchange(
      { operation: "codex-models", model: plan, native: refresh },
      new Request("https://native.invalid/models", { signal }),
    );
    return (await response.json()) as import("./types.js").Model[];
  }
  async prepareBody(
    provider:
      "gemini" | "gemini-interactions" | "vertex" | "kimi" | "kimi-ai" | "meta" | "aistudio",
    body: object,
    path: string,
    count: boolean,
    signal: AbortSignal,
  ): Promise<Record<string, any>> {
    const { response } = await this.exchange(
      { operation: "prepare-body", provider, url: path, count },
      new Request("https://native.invalid/prepare", {
        method: "POST",
        body: JSON.stringify(body),
        signal,
      }),
    );
    return (await response.json()) as Record<string, any>;
  }
  async cleanAntigravity(
    request: object,
    model: string,
    signal: AbortSignal,
  ): Promise<Record<string, any>> {
    const { response } = await this.exchange(
      { operation: "clean-antigravity" },
      new Request("https://native.invalid/clean", {
        method: "POST",
        body: JSON.stringify({ request, model }),
        signal,
      }),
    );
    return (await response.json()) as Record<string, any>;
  }
  async prepareAntigravityInteractions(
    body: object,
    signal: AbortSignal,
    count = false,
    path = "",
  ): Promise<PreparedAntigravityInteractions> {
    const { response, metadata } = await this.exchange(
      { operation: "prepare-body", provider: "antigravity", count, url: path },
      new Request("https://native.invalid/prepare", {
        method: "POST",
        body: JSON.stringify(body),
        signal,
      }),
    );
    return {
      body: (await response.json()) as Record<string, any>,
      upstreamStream: metadata.url?.includes(":streamGenerateContent") === true,
    };
  }
  async translateAntigravityInteractions(
    original: Record<string, any>,
    prepared: object,
    upstream: Response,
    signal: AbortSignal,
  ): Promise<Response> {
    if (!upstream.ok) return upstream;
    if (!upstream.body) throw new NativeProtocolError("Empty Antigravity response", 502);
    const prefix = Buffer.from(JSON.stringify({ original, prepared }));
    if (prefix.length > 256 * 1024 * 1024) {
      await upstream.body.cancel();
      throw new NativePreparationError("Translation context exceeds 256 MiB", 413);
    }
    const length = Buffer.alloc(4);
    length.writeUInt32BE(prefix.length);
    const reader = upstream.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(length);
        controller.enqueue(prefix);
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(chunk.value);
        } catch (error) {
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
        reader.releaseLock();
      },
    });
    const { response } = await this.exchange(
      {
        operation: "translate-antigravity-interactions",
        model: original.model,
        stream: original.stream === true,
      },
      new Request("https://native.invalid/translate", {
        method: "POST",
        body,
        signal,
        duplex: "half",
      } as RequestInit),
    );
    const headers = new Headers(upstream.headers);
    for (const key of ["content-length", "content-encoding", "transfer-encoding"])
      headers.delete(key);
    headers.set(
      "content-type",
      original.stream === true ? "text/event-stream" : "application/json",
    );
    return new Response(response.body, { status: response.status, headers });
  }
  async close() {
    this.closed = true;
    const managed = [...this.managed.values()];
    this.managed.clear();
    for (const entry of managed) clearTimeout(entry.timer);
    await Promise.allSettled(managed.map((entry) => entry.transport.close()));
    this.continuities.clear();
    for (const worker of [...this.workers, ...this.dedicatedWorkers]) worker.destroy();
    this.dedicatedWorkers.clear();
    this.workers.clear();
    this.idle = [];
    for (const wake of this.waiters.splice(0)) wake();
  }
}
