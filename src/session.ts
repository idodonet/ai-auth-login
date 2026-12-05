import type WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ConversationReplay, ReplayError } from "./replay.js";
import OpenAI from "openai";
import { NativeTransport, NativeProtocolError } from "./native.js";
import {
  discardResponse,
  hasBackpressure,
  retryAfterMilliseconds,
  retryAfterSeconds,
  shouldRetryHTTP,
} from "./http.js";
import { refreshClientVersion } from "./providers/client-versions.js";
import { isAntigravityGenerationPath } from "./providers/antigravity/index.js";
import { CredentialLock, CredentialLockedError, credentialLockKey } from "./lock.js";
import { recoverStream } from "./stream-recovery.js";
import { responsesToChat, executeChat, normalizeResponsesResponse } from "./protocols/responses.js";
import { executeOpenAI } from "./protocols/openai.js";
import { fail, ok } from "./result.js";
import { SessionError } from "./errors.js";
import { decodeState, encodeState } from "./state.js";
import { countedFetch, errorResponse, ownResponse } from "./transport.js";
import { getProvider, listProviders } from "./providers/registry.js";
import type {
  AdapterAuthSession,
  CredentialState,
  ProviderAdapter,
  ProviderContext,
} from "./providers/contract.js";
import type {
  Account,
  AuthOptions,
  AuthSession,
  AuthStatus,
  ConnectCredentials,
  Model,
  Provider,
  ProviderDescriptor,
  ProviderInput,
  ProviderError,
  Quota,
  QuotaWindow,
  RelayConnection,
  Result,
  SavedState,
  SDKOptions,
  SessionStats,
  SessionOptions,
  TokenCount,
} from "./types.js";

interface CredentialRefresh {
  promise: Promise<Result<AuthStatus>>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

/** Limits in-flight Antigravity generations for a credential. */
interface AntigravityGuard {
  limit: number;
  quota: boolean;
  lock: boolean | { timeoutMs?: number; staleMs?: number };
  active: number;
  waiters: (() => void)[];
}

interface AntigravityQuotaEntry {
  key: string;
  cached?: AntigravityQuotaSnapshot;
  pending?: Promise<AntigravityQuotaSnapshot>;
}

interface AntigravityQuotaSnapshot {
  expiresAt: number;
  windows: Quota["windows"];
  rateLimit?: ProviderError;
}

const antigravityQuotaCacheMs = 10 * 60_000;
const antigravityQuotaResetRetryMs = 30_000;
const antigravityQuotaDefaultBackoffSeconds = 60;

function validRetryCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

interface SDKRetryBudget {
  attempt: number;
  remaining: number;
  deadline: number;
  callerSignal?: AbortSignal | null;
}

const sdkRetryBudgets = new WeakMap<Headers, SDKRetryBudget>();

class SessionSDK extends OpenAI {
  protected override async prepareOptions(options: Awaited<Parameters<OpenAI["request"]>[0]>) {
    if (!validRetryCount(options.maxRetries ?? this.maxRetries))
      throw new RangeError("maxRetries must be a nonnegative integer.");
    await super.prepareOptions(options);
  }

  override async buildRequest(...args: Parameters<OpenAI["buildRequest"]>) {
    const request = await super.buildRequest(...args);
    const [options, attempt] = args;
    const retryCount = attempt?.retryCount ?? 0;
    const headers = new Headers(request.req.headers);
    request.req.headers = headers;
    sdkRetryBudgets.set(headers, {
      attempt: retryCount,
      remaining: (options.maxRetries ?? this.maxRetries) - retryCount,
      deadline: Date.now() + request.timeout,
      callerSignal: options.signal,
    });
    return request;
  }
}

/**
 * Returns the soonest-resetting window when every numerically reported quota
 * window is exhausted; any remaining allowance means generation may proceed.
 */
function antigravityExhausted(windows: Quota["windows"]): QuotaWindow | null {
  if (!windows.length) return null;
  let exhausted: QuotaWindow | null = null;
  for (const window of windows) {
    if (window.remainingPercent === null) continue;
    if (window.remainingPercent > 0) return null;
    if (
      !exhausted ||
      Date.parse(window.resetsAt ?? "9999") < Date.parse(exhausted.resetsAt ?? "9999")
    )
      exhausted = window;
  }
  return exhausted;
}

export class ProviderSession {
  private state: CredentialState | null = null;
  private restoreFailure: "missing-state" | "invalid-state" | "unsupported-state-version" =
    "missing-state";
  private adapters = new Map<ProviderInput, ProviderAdapter>();
  private closed = false;
  private generation = 0;
  private revision = 0;
  private refresh = new Map<string, CredentialRefresh>();
  private listeners = new Set<(state: SavedState | null) => void>();
  private controllers = new Set<AbortController>();
  private logins = new Set<() => void>();
  private antigravityGuard: AntigravityGuard | null = null;
  private readonly credentialLock = new CredentialLock();
  private antigravityQuota = new WeakMap<typeof globalThis.fetch, AntigravityQuotaEntry>();
  private stats: SessionStats = {
    startedAt: new Date().toISOString(),
    requestsSent: 0,
    requestsFailed: 0,
  };

  private readonly network: typeof globalThis.fetch;
  private native = new NativeTransport();
  private replay: ConversationReplay | undefined;
  private readonly defaultNetwork: typeof globalThis.fetch = (input, init) =>
    this.native.fetch(input, init);
  constructor(options: SessionOptions = {}) {
    this.network = options.fetch ?? this.defaultNetwork;
    const guard = options.antigravity;
    if (guard) {
      const limit = guard.maxConcurrent ?? 2;
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new TypeError("antigravity.maxConcurrent must be a positive integer.");
      this.antigravityGuard = {
        limit,
        quota: guard.quotaGuard ?? true,
        lock: guard.lock ?? true,
        active: 0,
        waiters: [],
      };
    }
    this.replay = options.replay === false ? undefined : new ConversationReplay(options.replay);
    if (options.state !== undefined) {
      const restored = decodeState(options.state);
      if (restored.ok) {
        this.state = restored.value;
      } else {
        this.restoreFailure =
          restored.error.code === "unsupported-state-version"
            ? "unsupported-state-version"
            : "invalid-state";
      }
    }
  }
  private getAdapter(provider: ProviderInput): ProviderAdapter | undefined {
    let adapter = this.adapters.get(provider);
    if (!adapter) {
      adapter = getProvider(provider);
      if (adapter) {
        this.adapters.set(provider, adapter);
      }
    }
    return adapter;
  }

  private antigravityQuotaSnapshot(
    credentials: Record<string, unknown>,
    fetch: typeof globalThis.fetch,
  ): Promise<AntigravityQuotaSnapshot> {
    // Quota belongs to an account and the transport that read it.
    const key = credentialLockKey(credentials);
    const existing = this.antigravityQuota.get(fetch);
    const entry: AntigravityQuotaEntry = existing?.key === key ? existing : { key };
    const cached = entry.cached;
    if (cached && Date.now() < cached.expiresAt) {
      return Promise.resolve(cached);
    }
    if (entry.pending) return entry.pending;
    // A failed or unsupported check stays empty for the cache window: block less,
    // probe again later.
    this.antigravityQuota.set(fetch, entry);
    entry.pending = this.getQuotaResult(fetch)
      .then((quota) => {
        const windows = quota.ok && quota.value.supported ? quota.value.windows : [];
        const now = Date.now();
        if (
          !quota.ok &&
          (quota.error.code === "rate-limited" || quota.error.retryAfterSeconds !== undefined)
        ) {
          const seconds = quota.error.retryAfterSeconds ?? antigravityQuotaDefaultBackoffSeconds;
          return (entry.cached = {
            expiresAt: now + seconds * 1000,
            windows,
            rateLimit: quota.error,
          });
        }
        const resetAt = Date.parse(antigravityExhausted(windows)?.resetsAt ?? "");
        const expiresAt = Number.isFinite(resetAt)
          ? Math.min(
              now + antigravityQuotaCacheMs,
              resetAt > now ? resetAt : now + antigravityQuotaResetRetryMs,
            )
          : now + antigravityQuotaCacheMs;
        return (entry.cached = { expiresAt, windows });
      })
      .finally(() => {
        delete entry.pending;
      });
    return entry.pending;
  }

  /**
   * Limits Antigravity generation requests to the configured concurrency and,
   * when every reported quota window is exhausted, holds the request locally
   * instead of sending it upstream. Returns a 429 response to short-circuit,
   * or null once the caller may proceed (and has taken a concurrency slot that
   * releases when the operation finishes).
   */
  private async antigravityHold(
    operation: {
      finish(): void;
      context: ProviderContext;
    },
    credentials: Record<string, unknown>,
  ): Promise<Response | null> {
    const guard = this.antigravityGuard;
    if (!guard) return null;
    const signal = operation.context.signal;
    if (guard.quota) {
      const snapshot = await this.awaitResult(
        this.antigravityQuotaSnapshot(credentials, operation.context.fetch).then(ok),
        signal,
      );
      signal.throwIfAborted();
      if (snapshot.ok && snapshot.value.rateLimit) {
        const remaining = Math.max(0, Math.ceil((snapshot.value.expiresAt - Date.now()) / 1000));
        return errorResponse(
          { ...snapshot.value.rateLimit, retryAfterSeconds: remaining },
          snapshot.value.rateLimit.status,
        );
      }
      const exhausted = snapshot.ok ? antigravityExhausted(snapshot.value.windows) : null;
      if (exhausted) {
        const milliseconds = Date.parse(exhausted.resetsAt ?? "") - Date.now();
        const retryAfter = Number.isFinite(milliseconds)
          ? String(
              milliseconds > 0
                ? Math.min(3600, Math.ceil(milliseconds / 1000))
                : antigravityQuotaResetRetryMs / 1000,
            )
          : "600";
        return Response.json(
          {
            error: {
              message: `Antigravity quota windows are exhausted; the request was held locally instead of being sent upstream${
                exhausted.resetsAt ? ` (resets ${exhausted.resetsAt})` : ""
              }.`,
              type: "rate_limit_error",
            },
          },
          { status: 429, headers: { "retry-after": retryAfter, "x-should-retry": "false" } },
        );
      }
    }
    const release = await new Promise<(() => void) | null>((resolve) => {
      if (signal.aborted) return resolve(null);
      let settled = false;
      const take = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          guard.waiters.shift()?.();
          return resolve(null);
        }
        guard.active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          guard.active--;
          guard.waiters.shift()?.();
        });
      };
      // A caller aborted while queued must reject promptly, not wait for the
      // active request to release its slot.
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = guard.waiters.indexOf(take);
        if (index >= 0) guard.waiters.splice(index, 1);
        resolve(null);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (guard.active < guard.limit) take();
      else guard.waiters.push(take);
    });
    if (!release) {
      // No slot was taken: the only way out of the wait without a slot is an abort.
      throw signal.reason ?? new DOMException("Operation was cancelled.", "AbortError");
    }
    const releases: (() => void)[] = [release];
    if (guard.lock) {
      try {
        const unlocked = await this.credentialLock.acquire(
          credentialLockKey(credentials),
          typeof guard.lock === "object" ? guard.lock : {},
          signal,
        );
        releases.push(unlocked);
      } catch (error) {
        for (const release of releases) release();
        // A caller abort while waiting on the lock is a cancellation, not a lock
        // conflict: surface the abort instead of a synthetic 423.
        if (signal.aborted) throw signal.reason;
        if (error instanceof CredentialLockedError)
          return Response.json(
            {
              error: {
                message: error.message,
                type: "server_error",
              },
            },
            { status: 423, headers: { "retry-after": "30" } },
          );
        throw error;
      }
    }
    const finish = operation.finish;
    operation.finish = () => {
      signal.removeEventListener("abort", operation.finish);
      for (const release of releases) release();
      finish();
    };
    signal.addEventListener("abort", operation.finish, { once: true });
    if (signal.aborted) {
      operation.finish();
      signal.throwIfAborted();
    }
    return null;
  }

  get provider(): Provider | null {
    return this.state?.provider ?? null;
  }
  getConnection(): RelayConnection | null {
    return !this.closed && this.state
      ? (this.getAdapter(this.state.provider)?.getConnection?.() ?? null)
      : null;
  }
  static listProviders(): readonly ProviderDescriptor[] {
    return listProviders();
  }
  exportState(): SavedState | null {
    return this.state ? encodeState(this.state) : null;
  }
  getStats(): SessionStats {
    return { ...this.stats };
  }
  onStateChange(listener: (state: SavedState | null) => void): () => void {
    if (!this.closed) {
      this.listeners.add(listener);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }
  private emit(): void {
    const current = this.state;
    const state = this.exportState();
    for (const listener of [...this.listeners]) {
      if (this.closed || this.state !== current) {
        break;
      }
      if (!this.listeners.has(listener)) {
        continue;
      }
      try {
        listener(state);
      } catch {
        /* Storage errors belong to the consumer. */
      }
    }
  }
  private context(
    fetch: typeof globalThis.fetch = this.network,
    signal?: AbortSignal,
    timeout: number | null = 600_000,
  ) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const combined = AbortSignal.any([
      controller.signal,
      ...(timeout === null ? [] : [AbortSignal.timeout(timeout)]),
      ...(signal ? [signal] : []),
    ]);
    const provider = this.state?.provider;
    if (fetch === this.defaultNetwork && (provider === "antigravity" || provider === "xai"))
      refreshClientVersion(provider, this.native.fetch);
    return {
      context: {
        fetch,
        signal: combined,
        codexModels: (plan, signal) =>
          this.native.codexModels(plan, signal, fetch === this.defaultNetwork),
        prepareClaude: this.native.prepareClaude.bind(this.native),
        prepareBody: this.native.prepareBody.bind(this.native),
        prepareDevin: this.native.prepareDevin.bind(this.native),
        prepareAntigravity: (body, count, signal, chat) =>
          this.native.prepareAntigravityInteractions(
            body,
            signal,
            count,
            chat ? "chat" : "generateContent",
          ),
        prepareAntigravityInteractions: this.native.prepareAntigravityInteractions.bind(
          this.native,
        ),
        translateAntigravityInteractions: this.native.translateAntigravityInteractions.bind(
          this.native,
        ),
        websocketConnection: this.native.websocketConnection.bind(this.native),
        cleanAntigravity: this.native.cleanAntigravity.bind(this.native),
      } satisfies ProviderContext,
      finish: () => {
        this.controllers.delete(controller);
      },
      controller,
    };
  }
  private stale(
    generation: number,
    revision?: number,
  ): Extract<Result<never>, { ok: false }> | null {
    if (this.closed) {
      return {
        ok: false,
        error: { code: "closed", message: "Session is closed.", retryable: false },
      };
    }
    if (generation !== this.generation || (revision !== undefined && revision !== this.revision)) {
      return {
        ok: false,
        error: {
          code: "cancelled",
          message: "Session changed while the operation was in progress.",
          retryable: false,
        },
      };
    }
    return null;
  }
  private async safe<T>(
    action: () => Promise<Result<T>>,
    signal?: AbortSignal,
  ): Promise<Result<T>> {
    try {
      const result = await action();
      return signal?.aborted ? fail("cancelled", "Operation was cancelled.") : result;
    } catch (error) {
      return this.closed
        ? fail("closed", "Session is closed.")
        : signal?.aborted
          ? fail("cancelled", "Operation was cancelled.")
          : error instanceof NativeProtocolError
            ? fail(
                error.status === 400 || error.status === 422 ? "unsupported" : "provider-error",
                error.message,
                error.status === 429 || error.status >= 500,
              )
            : fail("network-error", "Provider request failed.", true);
    }
  }
  private abortResources(): void {
    for (const cancel of [...this.logins]) {
      cancel();
    }
    for (const controller of this.controllers) {
      controller.abort(new DOMException("Session changed", "AbortError"));
    }
    this.controllers.clear();
  }
  private async commit(state: CredentialState, adapter: ProviderAdapter): Promise<void> {
    this.generation++;
    this.revision++;
    this.refresh.clear();
    // A new credential invalidates any cached or in-flight quota snapshot.
    this.antigravityQuota = new WeakMap();
    this.abortResources();
    const nativeClosed = this.resetNative();
    const previous = [...new Set(this.adapters.values())].filter((value) => value !== adapter);
    this.adapters.clear();
    this.adapters.set(state.provider, adapter);
    this.state = structuredClone(state);
    this.emit();
    await Promise.allSettled([nativeClosed, ...previous.map((value) => value.close?.())]);
  }
  private resetNative(): Promise<void> {
    const previous = this.native;
    this.native = new NativeTransport();
    return previous.close();
  }

  private unwrap<T>(result: Result<T>): T {
    if (result.ok) return result.value;
    throw new SessionError(result.error);
  }

  async checkAuth(): Promise<AuthStatus> {
    return this.unwrap(await this.checkAuthResult());
  }
  private async checkAuthResult(): Promise<Result<AuthStatus>> {
    return this.checkCredentials();
  }
  private async awaitResult<T>(
    promise: Promise<Result<T>>,
    signal?: AbortSignal,
  ): Promise<Result<T>> {
    if (!signal) return promise;
    if (signal.aborted) {
      void promise.catch(() => {});
      return fail("cancelled", "Operation was cancelled.");
    }
    let abort!: () => void;
    const cancelled = new Promise<Result<T>>((resolve) => {
      abort = () => resolve(fail("cancelled", "Operation was cancelled."));
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([promise, cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  private async awaitRefresh(
    refresh: CredentialRefresh,
    signal?: AbortSignal,
  ): Promise<Result<AuthStatus>> {
    refresh.waiters++;
    try {
      return await this.awaitResult(refresh.promise, signal);
    } finally {
      refresh.waiters--;
      // A quota deadline owns only its wait, not another caller's token refresh.
      if (refresh.waiters === 0 && !refresh.settled)
        refresh.controller.abort(new DOMException("No credential waiters remain", "AbortError"));
    }
  }
  private async checkCredentials(
    fetch?: typeof globalThis.fetch,
    options: { validate?: boolean; forceRefresh?: boolean } = { validate: true },
    signal?: AbortSignal,
  ): Promise<Result<AuthStatus>> {
    if (this.closed) {
      return fail("closed", "Session is closed.");
    }
    if (!this.state) {
      return ok({ valid: false, reason: this.restoreFailure });
    }
    if (signal?.aborted) return fail("cancelled", "Operation was cancelled.");
    const generation = this.generation;
    const key = JSON.stringify(options);
    const pending = this.refresh.get(key);
    if (pending) {
      const result = await this.awaitRefresh(pending, signal);
      return this.stale(generation) ?? result;
    }
    const other = this.refresh.values().next().value;
    if (other) {
      const before = this.exportState();
      const result = await this.awaitRefresh(other, signal);
      const stale = this.stale(generation);
      if (stale) return stale;
      if (!result.ok || !result.value.valid) {
        return result;
      }
      if (options.validate || (options.forceRefresh && before === this.exportState())) {
        return this.checkCredentials(fetch, options, signal);
      }
      return result;
    }
    const revision = this.revision;
    const state = structuredClone(this.state);
    const adapter = this.getAdapter(state.provider);
    if (!adapter) {
      return fail("invalid-state", "Saved provider is unavailable.");
    }
    const operation = this.context(fetch);
    const task = (async (): Promise<Result<AuthStatus>> => {
      try {
        let checked = await this.safe(
          () => adapter.checkAuth(state, operation.context, { ...options, validate: false }),
          operation.context.signal,
        );
        if (options.validate && checked.ok) {
          const stale = this.stale(generation, revision);
          if (stale) {
            return stale;
          }
          if (checked.value.provider !== state.provider) {
            return fail("invalid-state", "Provider returned mismatched credentials.");
          }
          if (encodeState(checked.value) !== this.exportState()) {
            this.state = structuredClone(checked.value);
            this.emit();
          }
          const changed = this.stale(generation, revision);
          if (changed) {
            return changed;
          }
          const prepared = structuredClone(checked.value);
          checked = await this.safe(
            () => adapter.checkAuth(prepared, operation.context, { validate: true }),
            operation.context.signal,
          );
        }
        const stale = this.stale(generation, revision);
        if (stale) {
          return stale;
        }
        if (!checked.ok) {
          if (
            checked.error.code === "auth-required" ||
            checked.error.code === "auth-expired" ||
            checked.error.code === "auth-denied"
          ) {
            return ok({ valid: false, reason: "reauth-required" });
          }
          return checked;
        }
        if (checked.value.provider !== state.provider) {
          return fail("invalid-state", "Provider returned mismatched credentials.");
        }
        if (encodeState(checked.value) !== this.exportState()) {
          this.state = structuredClone(checked.value);
          this.emit();
        }
        return this.stale(generation, revision) ?? ok({ valid: true });
      } finally {
        operation.finish();
      }
    })();
    const entry: CredentialRefresh = {
      promise: this.awaitResult(task, operation.context.signal),
      controller: operation.controller,
      waiters: 0,
      settled: false,
    };
    entry.promise = entry.promise.finally(() => {
      entry.settled = true;
      operation.finish();
      if (this.refresh.get(key) === entry) this.refresh.delete(key);
    });
    this.refresh.set(key, entry);
    const result = await this.awaitRefresh(entry, signal);
    return this.stale(generation) ?? result;
  }

  async beginAuth(provider: ProviderInput, options?: AuthOptions): Promise<AuthSession> {
    return this.unwrap(await this.beginAuthResult(provider, options));
  }
  private async beginAuthResult(
    provider: ProviderInput,
    options?: AuthOptions,
  ): Promise<Result<AuthSession>> {
    if (this.closed) {
      return fail("closed", "Session is closed.");
    }
    const adapter = this.getAdapter(provider);
    if (!adapter) {
      return fail("unsupported", "Provider is not supported.");
    }
    const generation = this.generation;
    const revision = ++this.revision;
    for (const cancel of [...this.logins]) {
      cancel();
    }
    const operation = this.context();
    const started = await this.safe(
      () => adapter.beginAuth(operation.context, options),
      operation.context.signal,
    );
    const stale = this.stale(generation, revision);
    if (!started.ok || stale) {
      if (started.ok) {
        started.value.cancel();
      }
      operation.finish();
      return stale ?? (started as Result<never>);
    }
    const login: AdapterAuthSession = started.value;
    let settled = false;
    let running = false;
    const cancel = () => {
      if (!settled) {
        settled = true;
        operation.controller.abort();
        login.cancel();
        operation.finish();
        this.logins.delete(cancel);
      }
    };
    this.logins.add(cancel);
    const complete = async (
      action: () => Promise<Result<CredentialState>>,
    ): Promise<Result<void>> => {
      if (settled) {
        return fail("cancelled", "Login session is no longer active.");
      }
      if (running) {
        return fail("provider-error", "Login completion is already in progress.");
      }
      running = true;
      try {
        const result = await this.safe(action, operation.context.signal);
        const stale = this.stale(generation, revision);
        if (stale) {
          return stale;
        }
        if (!result.ok) {
          return result;
        }
        if (result.value.provider !== adapter.descriptor.id) {
          return fail("invalid-state", "Provider returned mismatched credentials.");
        }
        settled = true;
        operation.finish();
        this.logins.delete(cancel);
        login.cancel();
        await this.commit(result.value, adapter);
        return ok(undefined);
      } finally {
        running = false;
      }
    };
    return ok(
      login.kind === "callback"
        ? {
            kind: "callback",
            url: login.url,
            expiresAt: login.expiresAt,
            cancel,
            complete: async (url: string) => {
              this.unwrap(await complete(() => login.complete(url)));
            },
          }
        : {
            kind: "device",
            url: login.url,
            userCode: login.userCode,
            expiresAt: login.expiresAt,
            cancel,
            wait: async () => {
              this.unwrap(await complete(() => login.wait()));
            },
          },
    );
  }

  async connect(provider: ProviderInput, credentials: ConnectCredentials): Promise<void> {
    return this.unwrap(await this.connectResult(provider, credentials));
  }
  private async connectResult(
    provider: ProviderInput,
    credentials: ConnectCredentials,
  ): Promise<Result<void>> {
    if (this.closed) {
      return fail("closed", "Session is closed.");
    }
    const adapter = this.getAdapter(provider);
    if (!adapter) {
      return fail("unsupported", "Provider is not supported.");
    }
    const generation = this.generation;
    const revision = ++this.revision;
    const operation = this.context();
    try {
      const result = await this.safe(
        () => adapter.connect(credentials, operation.context),
        operation.context.signal,
      );
      const stale = this.stale(generation, revision);
      if (stale) {
        return stale;
      }
      if (!result.ok) {
        return result;
      }
      if (result.value.provider !== adapter.descriptor.id) {
        return fail("invalid-state", "Provider returned mismatched credentials.");
      }
      operation.finish();
      await this.commit(result.value, adapter);
      return ok(undefined);
    } finally {
      operation.finish();
    }
  }

  private async read<T>(
    action: (
      adapter: ProviderAdapter,
      state: CredentialState,
      context: ProviderContext,
    ) => Promise<Result<T>>,
    fetch?: typeof globalThis.fetch,
    timeout = 600_000,
  ): Promise<Result<T>> {
    if (this.closed) return fail("closed", "Session is closed.");
    const generation = this.generation;
    const operation = this.context(fetch, undefined, timeout);
    try {
      const auth = await this.checkCredentials(
        fetch,
        { validate: false },
        operation.context.signal,
      );
      const stale = this.stale(generation);
      if (stale) return stale;
      if (!auth.ok) return auth;
      if (!auth.value.valid || !this.state)
        return fail("auth-required", "Authenticate this session first.");
      if (operation.context.signal.aborted) return fail("cancelled", "Operation was cancelled.");
      const state = structuredClone(this.state);
      const adapter = this.getAdapter(state.provider)!;
      const result = await this.awaitResult(
        this.safe(() => action(adapter, state, operation.context), operation.context.signal),
        operation.context.signal,
      );
      return this.stale(generation) ?? result;
    } finally {
      operation.finish();
    }
  }
  async getAccount(): Promise<Account | null> {
    return this.unwrap(await this.getAccountResult());
  }
  private async getAccountResult(): Promise<Result<Account | null>> {
    return this.read((adapter, state, context) => adapter.getAccount(state, context));
  }
  async getQuota(): Promise<Quota> {
    return this.unwrap(await this.getQuotaResult());
  }
  private async getQuotaResult(fetch?: typeof globalThis.fetch): Promise<Result<Quota>> {
    return this.read((adapter, state, context) => adapter.getQuota(state, context), fetch, 60_000);
  }
  async listModels(): Promise<readonly Model[]> {
    return this.unwrap(await this.listModelsResult());
  }
  private async listModelsResult(): Promise<Result<readonly Model[]>> {
    return this.read((adapter, state, context) => adapter.listModels(state, context));
  }

  async openResponsesSocket(
    options: { signal?: AbortSignal; headers?: HeadersInit } = {},
  ): Promise<WebSocket> {
    return this.unwrap(await this.openResponsesSocketResult(options));
  }
  private async openResponsesSocketResult(
    options: { signal?: AbortSignal; headers?: HeadersInit } = {},
  ): Promise<Result<WebSocket>> {
    const generation = this.generation;
    const auth = await this.checkCredentials(undefined, { validate: false }, options.signal);
    const changed = this.stale(generation);
    if (changed) return changed;
    if (!auth.ok) return auth;
    if (!auth.value.valid || !this.state)
      return fail("auth-required", "Authenticate this session first.");
    const state = structuredClone(this.state),
      adapter = this.getAdapter(state.provider)!;
    if (!adapter.openResponsesSocket)
      return fail("unsupported", "This provider has no Responses WebSocket transport.");
    const operation = this.context(undefined, options.signal, null);
    const result = await this.safe(
      () =>
        adapter.openResponsesSocket!(state, {
          ...operation.context,
          socketHeaders: new Headers(options.headers),
        }),
      operation.context.signal,
    );
    const stale = this.stale(generation);
    if (!result.ok || stale) {
      if (result.ok) result.value.terminate();
      operation.finish();
      return stale ?? result;
    }
    if (result.value.readyState === result.value.CLOSED) operation.finish();
    else result.value.once("close", operation.finish);
    return result;
  }

  async countTokens(
    input:
      | OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming
      | OpenAI.Responses.ResponseCreateParamsNonStreaming,
  ): Promise<TokenCount> {
    return this.unwrap(await this.countTokensResult(input));
  }
  private async countTokensResult(
    input:
      | OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming
      | OpenAI.Responses.ResponseCreateParamsNonStreaming,
  ): Promise<Result<TokenCount>> {
    return this.read(async (adapter, state, context) => {
      let body: typeof input | Record<string, unknown>;
      try {
        body = "input" in input ? responsesToChat(input) : input;
      } catch {
        return fail("unsupported", "Unsupported token-count input.");
      }
      const response = await adapter.execute(
        new Request("https://provider-session.invalid/v1/chat/completions/count_tokens", {
          method: "POST",
          body: JSON.stringify(body),
          signal: context.signal,
        }),
        state,
        context,
      );
      if (!response.ok) {
        void discardResponse(response);
        const retryAfter = retryAfterSeconds(response.headers);
        return {
          ok: false,
          error: {
            code:
              response.status === 404
                ? "unsupported"
                : response.status === 401 || response.status === 403
                  ? "auth-required"
                  : response.status === 429
                    ? "rate-limited"
                    : "provider-error",
            message: "Token counting failed.",
            retryable: response.status === 429 || response.status >= 500,
            status: response.status,
            ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
          },
        };
      }
      const value = (await response.json()) as { input_tokens?: unknown; estimated?: boolean };
      if (!Number.isSafeInteger(value.input_tokens) || Number(value.input_tokens) < 0)
        return fail("provider-error", "Invalid upstream token count.");
      return ok({ inputTokens: Number(value.input_tokens), estimated: value.estimated === true });
    });
  }

  async createSDK(options: SDKOptions = {}): Promise<OpenAI> {
    return this.unwrap(await this.createSDKResult(options));
  }
  private async createSDKResult(options: SDKOptions = {}): Promise<Result<OpenAI>> {
    if (options.maxRetries !== undefined && !validRetryCount(options.maxRetries))
      return fail("invalid-state", "maxRetries must be a nonnegative integer.");
    if (
      options.conversationId !== undefined &&
      (typeof options.conversationId !== "string" ||
        !options.conversationId.trim() ||
        options.conversationId.length > 512)
    )
      return fail(
        "invalid-state",
        "conversationId must be a nonempty string up to 512 characters.",
      );
    if (
      options.responsesTransport !== undefined &&
      !["auto", "http", "websocket"].includes(options.responsesTransport)
    )
      return fail("invalid-state", "Invalid responsesTransport.");
    if (
      options.streamRetries !== undefined &&
      (!Number.isSafeInteger(options.streamRetries) || options.streamRetries < 0)
    )
      return fail("invalid-state", "streamRetries must be a nonnegative integer.");
    const network = options.fetch ?? this.network;
    if (options.responsesTransport === "websocket" && network !== this.defaultNetwork)
      return fail(
        "unsupported",
        "Managed WebSockets require the package's native transport; custom fetch owns HTTP requests.",
      );
    const generation = this.generation;
    const auth = await this.checkCredentials(network);
    const changed = this.stale(generation);
    if (changed) return changed;
    if (!auth.ok) {
      return auth;
    }
    if (!auth.value.valid) {
      return fail("auth-required", "Authenticate this session first.");
    }
    const conversation = options.conversationId ?? randomUUID();
    const managed = { ...options } as Record<string, unknown>;
    for (const key of [
      "apiKey",
      "adminAPIKey",
      "baseURL",
      "provider",
      "dataResidency",
      "workloadIdentity",
      "streamRetries",
      "conversationId",
      "responsesTransport",
    ]) {
      delete managed[key];
    }
    const dispatch = async (request: Request): Promise<Response> => {
      const stale = this.stale(generation);
      if (stale) {
        return errorResponse(stale.error, 401);
      }
      const url = new URL(request.url);
      if (url.origin !== "https://provider-session.invalid") {
        return errorResponse(
          {
            code: "unsupported",
            message: "SDK URL overrides are not supported.",
            retryable: false,
          },
          400,
        );
      }
      const auth = await this.checkCredentials(network, { validate: false }, request.signal);
      const changed = this.stale(generation);
      if (changed) {
        return errorResponse(changed.error, 401);
      }
      if (!auth.ok) {
        return errorResponse(auth.error);
      }
      if (!auth.value.valid || !this.state) {
        return errorResponse(
          {
            code: "auth-required",
            message: "Authenticate this session first.",
            retryable: false,
          },
          401,
        );
      }
      let state = structuredClone(this.state);
      const adapter = this.getAdapter(state.provider)!;
      // request.signal already carries the SDK timeout; a second fixed limit would cut long generations.
      const operation = this.context(network, request.signal, null);
      try {
        // Quota display and model listing stay ungated; only generation flows
        // through the Antigravity concurrency and quota guardrails.
        if (
          state.provider === "antigravity" &&
          request.method === "POST" &&
          isAntigravityGenerationPath(url.pathname)
        ) {
          const blocked = await this.antigravityHold(operation, state.credentials);
          if (blocked) {
            operation.finish();
            return blocked;
          }
        }
        if (request.method === "GET" && /^\/v1\/models(?:\/[^/]+)?\/?$/.test(url.pathname)) {
          const models = await this.safe(
            () => adapter.listModels(state, operation.context),
            operation.context.signal,
          );
          const changed = this.stale(generation);
          operation.finish();
          if (changed) {
            return errorResponse(changed.error, 401);
          }
          if (!models.ok) {
            return errorResponse(models.error);
          }
          const id = url.pathname.replace(/^\/v1\/models\/?/, "");
          if (id) {
            const model = models.value.find((model) => model.id === decodeURIComponent(id));
            return model
              ? Response.json(model)
              : errorResponse(
                  { code: "unsupported", message: "Model was not found.", retryable: false },
                  404,
                );
          }
          return Response.json({ object: "list", data: models.value });
        }
        const headers = new Headers(request.headers);
        for (const key of [
          "authorization",
          "x-api-key",
          "api-key",
          "x-goog-api-key",
          "host",
          "cookie",
        ]) {
          headers.delete(key);
        }
        const cleaned = new Request(request, { headers });
        const useManaged =
          network === this.defaultNetwork &&
          options.responsesTransport !== "http" &&
          ["codex", "xai"].includes(state.provider);
        const session =
          request.headers.get("session-id") ??
          request.headers.get("session_id") ??
          request.headers.get("x-grok-conv-id") ??
          conversation;
        const attemptFetch = countedFetch(async (input, init) => {
          const target = new Request(input, init);
          return useManaged && new URL(target.url).origin === "https://provider-session.invalid"
            ? this.native.executeManaged(
                target,
                state,
                session,
                options.responsesTransport !== "websocket",
              )
            : network(input, init);
        }, this.stats);
        const executionContext: ProviderContext = {
          ...operation.context,
          fetch: attemptFetch,
          responsesHTTP: (input, credentials) => {
            const headers = new Headers(input.headers);
            headers.set("session-id", session);
            return this.native.responsesHTTP(
              new Request(input, {
                headers,
                signal: AbortSignal.any([input.signal, operation.context.signal]),
              }),
              credentials,
              attemptFetch,
            );
          },
          captureReasoning: !!this.replay,
          ...(useManaged
            ? {
                managedResponses: (input: Request) => {
                  const send = async (body: Record<string, any>, signal: AbortSignal) => {
                    const stream = body.stream === true;
                    const h = new Headers(input.headers);
                    h.set("session-id", session);
                    const response = await attemptFetch(
                      new Request("https://provider-session.invalid/v1/responses", {
                        method: "POST",
                        headers: h,
                        body: JSON.stringify({
                          ...body,
                          stream: true,
                          ...(this.replay
                            ? {
                                include: [
                                  ...new Set([
                                    ...(Array.isArray(body.include) ? body.include : []),
                                    "reasoning.encrypted_content",
                                  ]),
                                ],
                              }
                            : {}),
                        }),
                        signal,
                      }),
                    );
                    return stream ? response : normalizeResponsesResponse(response, signal, true);
                  };
                  return new URL(input.url).pathname === "/v1/chat/completions"
                    ? executeChat(input, send)
                    : executeOpenAI(input, send);
                },
              }
            : {}),
        };
        const retryRequest = cleaned.clone();
        let response = await adapter.execute(cleaned, state, executionContext);
        if (response.status === 401) {
          attemptFetch.markFailure();
          const refreshed = await this.checkCredentials(
            network,
            { validate: false, forceRefresh: true },
            operation.context.signal,
          );
          if (operation.context.signal.aborted) {
            void discardResponse(response);
            operation.context.signal.throwIfAborted();
          }
          if (!refreshed.ok && refreshed.error.code === "rate-limited") {
            void discardResponse(response);
            operation.finish();
            return errorResponse(refreshed.error);
          }
          if (
            refreshed.ok &&
            refreshed.value.valid &&
            this.state &&
            JSON.stringify(this.state.credentials) !== JSON.stringify(state.credentials) &&
            !this.stale(generation)
          ) {
            void discardResponse(response);
            operation.context.signal.throwIfAborted();
            state = structuredClone(this.state);
            response = await adapter.execute(retryRequest, state, executionContext);
          }
        }
        if (!response.ok) {
          attemptFetch.markFailure();
        }
        const changed = this.stale(generation);
        if (changed) {
          void discardResponse(response);
          operation.finish();
          return errorResponse(changed.error, 401);
        }
        return ownResponse(
          response,
          operation.finish,
          operation.context.signal,
          attemptFetch.markFailure,
        );
      } catch (error) {
        operation.finish();
        if (error instanceof NativeProtocolError && !operation.context.signal.aborted)
          return Response.json(
            {
              error: {
                message: error.message,
                type: error.status >= 500 ? "server_error" : "invalid_request_error",
              },
            },
            { status: error.status },
          );
        throw error;
      }
    };
    return ok(
      new SessionSDK({
        ...managed,
        apiKey: "internally-managed",
        baseURL: "https://provider-session.invalid/v1",
        fetch: async (input, init) => {
          const source = new Request(input, init);
          const budget =
            init?.headers instanceof Headers ? sdkRetryBudgets.get(init.headers) : undefined;
          const timeout = budget
            ? Math.max(1, budget.deadline - Date.now())
            : (options.timeout ?? 600_000);
          const operation = this.context(network, source.signal, timeout);
          try {
            const state = this.state;
            const scope =
              source.headers.get("session-id") ??
              source.headers.get("session_id") ??
              source.headers.get("x-grok-conv-id") ??
              options.conversationId ??
              "";
            const replay =
              this.replay && state && !this.stale(generation)
                ? await this.replay.prepare(
                    new Request(source, { signal: operation.context.signal }),
                    structuredClone(state),
                    scope,
                  )
                : { request: source, capture: async (response: Response) => response };
            let response = await recoverStream(
              new Request(replay.request, { signal: operation.context.signal }),
              dispatch,
              options.streamRetries ?? 3,
            );
            if (!response.ok && (hasBackpressure(response) || shouldRetryHTTP(response))) {
              const headers = new Headers(response.headers);
              const waitMs =
                retryAfterMilliseconds(headers) ??
                Math.min(500 * 2 ** (budget?.attempt ?? 0), 8000) * (1 - Math.random() * 0.25);
              if (
                budget &&
                budget.remaining > 0 &&
                shouldRetryHTTP(response) &&
                !(init?.body instanceof ReadableStream) &&
                waitMs < budget.deadline - Date.now() &&
                waitMs <= 2_147_483_647
              ) {
                void discardResponse(response);
                try {
                  await delay(waitMs, undefined, { signal: operation.context.signal });
                  // The wait has elapsed. The SDK still owns the next attempt and its retry count.
                  headers.delete("retry-after");
                  headers.set("retry-after-ms", "0");
                } catch (error) {
                  if (budget.callerSignal?.aborted) throw error;
                  headers.set("x-should-retry", "false");
                }
                response = new Response(null, {
                  status: response.status,
                  statusText: response.statusText,
                  headers,
                });
              } else {
                headers.set("x-should-retry", "false");
                response = new Response(response.body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers,
                });
              }
            }
            return ownResponse(
              await replay.capture(response),
              operation.finish,
              operation.context.signal,
            );
          } catch (error) {
            operation.finish();
            if (error instanceof ReplayError)
              return Response.json(
                {
                  error: {
                    message: error.message,
                    type: "conversation_replay_error",
                    code: "conversation_replay_error",
                  },
                },
                { status: error.status, headers: { "x-should-retry": "false" } },
              );
            throw error;
          }
        },
      }),
    );
  }

  async logout(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.generation++;
    this.revision++;
    this.refresh.clear();
    this.antigravityQuota = new WeakMap();
    this.abortResources();
    this.state = null;
    this.restoreFailure = "missing-state";
    const nativeClosed = this.resetNative();
    const previous = [...new Set(this.adapters.values())];
    this.adapters.clear();
    this.emit();
    await Promise.all([
      nativeClosed,
      Promise.allSettled(previous.map((adapter) => adapter.close?.())),
    ]);
  }
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.generation++;
    this.revision++;
    this.abortResources();
    this.listeners.clear();
    await Promise.allSettled(
      [...new Set(this.adapters.values())].map((adapter) => adapter.close?.()),
    );
    this.adapters.clear();
    await this.native.close();
  }
}
