import { ProviderSession, SessionError, type AuthSession, type Result } from "ai-auth-login";
import type {
  ChatEvent,
  ChatRequest,
  SessionEvent,
  SessionView,
  TabAction,
} from "../shared/types.js";

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const failure = (message: string): Result<never> => ({
  ok: false,
  error: { code: "provider-error", message, retryable: false },
});
interface Tab {
  sdk: ProviderSession;
  login: AuthSession | null;
  view: SessionView;
  busy: boolean;
  chat: AbortController | null;
  revision: number;
}

export class SessionManager {
  private tabs = new Map<string, Tab>();
  constructor(
    private emit: (event: SessionEvent) => void,
    private factory = (state?: string) => new ProviderSession({ state }),
  ) {}

  private create(id: string, state?: string): Tab {
    const sdk = this.factory(state);
    const tab: Tab = {
      sdk,
      login: null,
      busy: false,
      chat: null,
      revision: 0,
      view: {
        id,
        provider: sdk.provider,
        sdkState: sdk.exportState(),
        auth: { valid: false, reason: "missing-state" },
        login: null,
        account: null,
        quota: null,
        models: [],
        stats: sdk.getStats(),
        connection: null,
        warnings: [],
      },
    };
    sdk.onStateChange((state) => {
      if (this.tabs.get(id) !== tab) {
        return;
      }
      tab.view.sdkState = state;
      this.emit({ type: "state", tabId: id, state });
    });
    this.tabs.set(id, tab);
    return tab;
  }

  private snapshot(tab: Tab): SessionView {
    const login = tab.login;
    return {
      ...tab.view,
      provider: tab.sdk.provider,
      sdkState: tab.sdk.exportState(),
      stats: tab.sdk.getStats(),
      connection: tab.sdk.getConnection(),
      login: login
        ? {
            kind: login.kind,
            url: login.url,
            expiresAt: login.expiresAt,
            userCode: login.kind === "device" ? login.userCode : null,
          }
        : null,
    };
  }
  private publish(tab: Tab): SessionView {
    const view = this.snapshot(tab);
    if (this.tabs.get(view.id) === tab) {
      this.emit({ type: "session", tabId: view.id, session: view });
    }
    return view;
  }
  snapshots(): SessionView[] {
    return [...this.tabs.values()].map((tab) => this.snapshot(tab));
  }

  private async refresh(tab: Tab): Promise<void> {
    const revision = tab.revision;
    const current = () => this.tabs.get(tab.view.id) === tab && tab.revision === revision;
    tab.view.warnings = [];
    try {
      const checked = await tab.sdk.checkAuth();
      if (!current()) return;
      tab.view.auth = checked;
      if (!checked.valid) return;
    } catch (error) {
      if (current()) {
        tab.view.auth = { valid: false, reason: "reauth-required" };
        const message = error instanceof SessionError ? error.message : "Could not check login.";
        tab.view.warnings.push(`Authentication: ${message}`);
      }
      return;
    }
    const [account, quota, models] = await Promise.allSettled([
      tab.sdk.getAccount(),
      tab.sdk.getQuota(),
      tab.sdk.listModels(),
    ]);
    if (!current()) {
      return;
    }
    if (account.status === "fulfilled") {
      tab.view.account = account.value;
    }
    if (quota.status === "fulfilled") {
      tab.view.quota = quota.value;
    }
    if (models.status === "fulfilled") {
      tab.view.models = models.value;
    }
    for (const [label, result] of [
      ["Account", account],
      ["Quota", quota],
      ["Models", models],
    ] as const) {
      if (result.status === "rejected") {
        const message =
          result.reason instanceof SessionError ? result.reason.message : "Request failed.";
        tab.view.warnings.push(`${label}: ${message}`);
      }
    }
  }

  async action(id: string, action: TabAction): Promise<Result<SessionView>> {
    let tab = this.tabs.get(id);
    let previous: Tab | undefined;
    if (action.type === "restore") {
      if (tab && (action.state === undefined || tab.sdk.exportState() === action.state)) {
        return ok(this.publish(tab));
      }
      previous = tab;
      tab = this.create(id, action.state);
      if (previous) {
        previous.revision++;
        previous.chat?.abort();
        previous.login?.cancel();
      }
    } else if (!tab) {
      tab = this.create(id);
    }
    if (action.type === "cancel-auth") {
      tab.revision++;
      tab.login?.cancel();
      tab.login = null;
      return ok(this.publish(tab));
    }
    if (action.type === "close" || action.type === "logout") {
      tab.revision++;
      tab.chat?.abort();
      tab.login?.cancel();
      tab.login = null;
      if (action.type === "close") {
        const view = this.snapshot(tab);
        this.tabs.delete(id);
        await tab.sdk.close();
        return ok(view);
      }
      await tab.sdk.logout();
      tab.view.auth = { valid: false, reason: "missing-state" };
      tab.view.account = null;
      tab.view.models = [];
      tab.view.quota = null;
      tab.view.warnings = [];
      return ok(this.publish(tab));
    }
    if (tab.busy) {
      return failure("Another session operation is in progress.");
    }
    const revision = ++tab.revision;
    const current = () => revision === tab.revision && this.tabs.get(id) === tab;
    tab.busy = true;
    try {
      if (previous) await previous.sdk.close();
      if (action.type === "begin-auth") {
        tab.login?.cancel();
        tab.login = null;
        const started = await tab.sdk.beginAuth(action.provider, {
          method: action.method,
        });
        if (revision === tab.revision) {
          tab.login = started;
        } else {
          started.cancel();
        }
      } else if (action.type === "complete-auth" || action.type === "wait-auth") {
        const login = tab.login;
        if (
          !login ||
          (action.type === "complete-auth" ? login.kind !== "callback" : login.kind !== "device")
        ) {
          return failure("Start the matching login first.");
        }
        if (login.kind === "callback" && action.type === "complete-auth")
          await login.complete(action.callbackURL);
        else if (login.kind === "device") await login.wait();
        if (tab.login === login) {
          tab.login = null;
        }
      } else if (action.type === "connect") {
        tab.chat?.abort();
        await tab.sdk.connect(action.provider, action.credentials);
      }
      if (action.type !== "begin-auth" && current()) {
        await this.refresh(tab);
      }
      return current() ? ok(this.publish(tab)) : failure("Session operation was cancelled.");
    } catch (error) {
      this.publish(tab);
      if (error instanceof SessionError) {
        const { code, message, retryable, status, retryAfterSeconds } = error;
        return { ok: false, error: { code, message, retryable, status, retryAfterSeconds } };
      }
      return failure("Session operation failed.");
    } finally {
      tab.busy = false;
    }
  }

  async chat(
    id: string,
    request: ChatRequest,
    signal: AbortSignal,
    emit: (event: ChatEvent) => Promise<void>,
  ): Promise<void> {
    const tab = this.tabs.get(id);
    if (!tab) {
      await emit({ type: "error", message: "Restore this tab first." });
      return;
    }
    if (tab.chat) {
      await emit({
        type: "error",
        message: "A response is already running in this tab.",
      });
      return;
    }
    const controller = new AbortController();
    tab.chat = controller;
    const combined = AbortSignal.any([signal, controller.signal]);
    try {
      const sdk = await tab.sdk.createSDK({
        maxRetries: 0,
        timeout: 120_000,
      });
      combined.throwIfAborted();
      const stream = await sdk.chat.completions.create(
        { model: request.model, messages: request.messages, stream: true },
        { signal: combined },
      );
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta.content;
        if (text) {
          await emit({ type: "delta", text });
        }
      }
      await emit({ type: "done" });
    } catch (error) {
      if (!combined.aborted) {
        const status =
          typeof error === "object" && error !== null && "status" in error ? error.status : null;
        const headers =
          error instanceof Error && "headers" in error && error.headers instanceof Headers
            ? error.headers
            : undefined;
        const retryAfterMs = headers?.get("retry-after-ms");
        const retryAfter =
          error instanceof SessionError ? error.retryAfterSeconds : headers?.get("retry-after");
        const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
        const wait =
          retryAfterMs && decimal.test(retryAfterMs)
            ? Math.ceil(Number(retryAfterMs) / 1000)
            : typeof retryAfter === "number" || (retryAfter && decimal.test(retryAfter))
              ? Math.ceil(Number(retryAfter))
              : typeof retryAfter === "string"
                ? Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000)
                : NaN;
        const message =
          status === 429
            ? Number.isSafeInteger(wait) && wait > 0
              ? `Provider rate limit reached. Retry after ${wait} seconds.`
              : "Provider rate limit reached. Wait before retrying."
            : status === 401 || status === 403
              ? "Provider rejected this login or model access. Refresh or sign in again."
              : error instanceof SessionError
                ? error.message
                : "Provider request failed. Check the login, model, and upstream connection.";
        await emit({ type: "error", message });
      }
    } finally {
      if (tab.chat === controller) {
        tab.chat = null;
      }
      this.publish(tab);
    }
  }
  async close(): Promise<void> {
    const tabs = [...this.tabs.values()];
    this.tabs.clear();
    for (const tab of tabs) {
      tab.chat?.abort();
      tab.login?.cancel();
    }
    await Promise.allSettled(tabs.map((tab) => tab.sdk.close()));
  }
}
