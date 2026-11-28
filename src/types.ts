import type OpenAI from "openai";
import type { ClientOptions } from "openai";

export type Provider =
  | "codex"
  | "claude"
  | "antigravity"
  | "kimi"
  | "kimi-ai"
  | "xai"
  | "devin"
  | "meta"
  | "gemini"
  | "gemini-interactions"
  | "vertex"
  | "aistudio"
  | "openai-compatibility";
export type ProviderInput = Provider | "kimi.ai" | "kimi.com";
/** Opaque JSON text containing secrets. Persist without inspecting it. */
export type SavedState = string;
export interface ReplayOptions {
  /** Defaults to the user's local data directory under ai-auth-login/replay. */
  directory?: string;
  /** Completed state retention. Default one hour. */
  ttlMs?: number;
  /** Maximum stored records (history and ID records share this bound). Default 1024. */
  maxEntries?: number;
}
export interface SessionOptions {
  state?: SavedState;
  fetch?: typeof globalThis.fetch;
  /** Durable completed conversation/reasoning replay is enabled by default. */
  replay?: ReplayOptions | false;
  /**
   * Antigravity guardrails that keep one credential shaped like a real IDE:
   * cap in-flight generation requests and hold requests locally while every
   * reported quota window is exhausted instead of hammering upstream.
   */
  antigravity?: {
    /** Maximum concurrent Antigravity generation requests. Default 2. */
    maxConcurrent?: number;
    /**
     * Check the account's quota windows before each Antigravity generation and
     * answer 429 locally when every reported window is exhausted. Default true.
     */
    quotaGuard?: boolean;
    /**
     * Cross-process lock so several processes sharing one Antigravity credential
     * serialize instead of opening parallel sessions. Default true; pass false
     * to disable or an object to tune timeouts.
     */
    lock?: boolean | { timeoutMs?: number; staleMs?: number; pollMs?: number };
  };
}
export type SDKOptions = Omit<
  ClientOptions,
  "apiKey" | "adminAPIKey" | "baseURL" | "provider" | "dataResidency" | "workloadIdentity"
> & {
  /** Additional requests after an unexpectedly interrupted text stream. Default: 3; 0 disables. */
  streamRetries?: number;
  /** Stable caller-owned conversation identity for replay and managed socket reuse. */
  conversationId?: string;
  /** Codex/xAI Responses transport. Auto reuses sockets and permits HTTP upgrade fallback. */
  responsesTransport?: "auto" | "http" | "websocket";
};
export type ErrorCode =
  | "invalid-state"
  | "unsupported-state-version"
  | "invalid-callback"
  | "auth-denied"
  | "auth-expired"
  | "auth-required"
  | "network-error"
  | "rate-limited"
  | "unsupported"
  | "cancelled"
  | "closed"
  | "provider-error";
export interface ProviderError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  /** HTTP status when an upstream HTTP request failed. */
  status?: number;
  /** Upstream Retry-After hint in seconds, when the server sent one. */
  retryAfterSeconds?: number;
}
export type Result<T> = { ok: true; value: T } | { ok: false; error: ProviderError };
export type AuthStatus =
  | { valid: true }
  | {
      valid: false;
      reason: "missing-state" | "invalid-state" | "unsupported-state-version" | "reauth-required";
    };
export interface AuthOptions {
  method?: "callback" | "device";
}
export type AuthSession =
  | {
      readonly kind: "callback";
      readonly url: string;
      readonly expiresAt: string;
      complete(callbackURL: string): Promise<void>;
      cancel(): void;
    }
  | {
      readonly kind: "device";
      readonly url: string;
      readonly userCode: string | null;
      readonly expiresAt: string;
      wait(): Promise<void>;
      cancel(): void;
    };
export interface Account {
  id: string | null;
  email: string | null;
  plan: string | null;
  isFree: boolean | null;
  lastAuthenticatedAt: string | null;
}
export interface QuotaWindow {
  id?: string;
  group?: { id: string; name: string; description?: string };
  description?: string;
  /** Shared feature/limit scope; not necessarily a model identifier. */
  scope?: string;
  name: string;
  model: string | null;
  durationSeconds: number | null;
  remainingPercent: number | null;
  remaining: number | null;
  limit: number | null;
  unit: "requests" | "tokens" | "credits" | "usd-cents" | null;
  resetsAt: string | null;
}
/** Financial balances and spending budgets, separate from subscription rate limits. */
export interface QuotaBalance {
  id?: string;
  name: string;
  remainingPercent: number | null;
  remaining: number | null;
  limit: number | null;
  unit: "credits" | "usd-cents" | "usd";
  resetsAt: string | null;
  unlimited?: boolean;
}
export interface QuotaUsageBreakdown {
  name: string;
  usedPercent: number | null;
}
export interface Quota {
  supported: boolean;
  checkedAt: string;
  windows: readonly QuotaWindow[];
  balances?: readonly QuotaBalance[];
  usageBreakdown?: readonly QuotaUsageBreakdown[];
  warnings?: readonly { source: string; message: string }[];
}
export interface SessionStats {
  startedAt: string;
  requestsSent: number;
  requestsFailed: number;
}
export type AuthMethod = "callback" | "device" | "api-key" | "service-account" | "relay";
export type Endpoint =
  | "models"
  | "chat.completions"
  | "responses"
  | "embeddings"
  | "images"
  | "audio"
  | "videos"
  | "count_tokens"
  | "messages"
  | "generateContent"
  | "interactions"
  | "responses.compact"
  | "responses.websocket";
export interface ProviderDescriptor {
  id: Provider;
  name: string;
  authMethods: readonly AuthMethod[];
  endpoints: readonly Endpoint[];
  quota: boolean;
  modelDiscovery?: "live" | "catalog" | "configured" | "unsupported";
}
export type ConnectCredentials =
  | {
      kind: "api-key";
      apiKey: string;
      baseURL?: string;
      project?: string;
      location?: string;
      /** Vertex only: enable native Interactions requests alongside GenerateContent. */
      interactions?: boolean;
      headers?: Record<string, string>;
    }
  | {
      kind: "service-account";
      serviceAccount: string | Record<string, unknown>;
      project?: string;
      location?: string;
      /** Vertex only: enable native Interactions requests alongside GenerateContent. */
      interactions?: boolean;
    }
  | { kind: "relay"; url?: string; token?: string };
export type Model = OpenAI.Model;

export interface RelayConnection {
  url: string;
  token: string;
}

export interface TokenCount {
  inputTokens: number;
  /** Local BPE estimates exclude multimodal tokens and protocol overhead. */
  estimated: boolean;
}
