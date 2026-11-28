import { connectResponsesSocket } from "../../protocols/websocket.js";
import { executeSpeech } from "./speech.js";
import { estimateTokens } from "../../protocols/tokens.js";
import { executeVideo } from "./videos.js";
import { createDeviceSession } from "../../auth/device.js";
import { fail, ok } from "../../result.js";
import { rateLimitFailure } from "../../http.js";
import type { QuotaBalance, QuotaWindow, Result } from "../../types.js";
import type { CredentialState, ProviderAdapter, ProviderContext } from "../contract.js";
import { executeOpenAI, protocolError } from "../../protocols/openai.js";
import { executeChat, normalizeResponsesResponse } from "../../protocols/responses.js";
import { quota, quotaJSON, record, number, percent, resetTimestamp, window } from "../quota.js";
import { clientVersion } from "../client-versions.js";

const clientID = "b1a00492-073a-47ea-816f-4c329264a828";
const scope = "openid profile email offline_access grok-cli:access api:access";
const models = [
  "grok-4.7",
  "grok-4.7-build-fast",
  "grok-4.6",
  "grok-build-0.1",
  "grok-4.5",
  "grok-4.3",
  "grok-4.20-0309-reasoning",
  "grok-4.20-0309-non-reasoning",
  "grok-4.20-multi-agent-0309",
  "grok-3-mini",
  "grok-3-mini-fast",
  "grok-composer-2.5-fast",
  "grok-imagine-video",
  "grok-imagine-video-1.5",
  "grok-imagine-video-1.5-preview",
];

function trustedEndpoint(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Invalid xAI endpoint");
  }
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !(url.hostname === "x.ai" || url.hostname.endsWith(".x.ai"))
  ) {
    throw new Error("Untrusted xAI endpoint");
  }
  return url.href;
}
async function discovery(context: ProviderContext) {
  const response = await context.fetch("https://auth.x.ai/.well-known/openid-configuration", {
    signal: context.signal,
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error("xAI discovery failed");
  }
  const data = (await response.json()) as Record<string, unknown>;
  return {
    device: trustedEndpoint(data.device_authorization_endpoint),
    token: trustedEndpoint(data.token_endpoint),
  };
}
async function post(url: string, body: Record<string, string>, context: ProviderContext) {
  return context.fetch(trustedEndpoint(url), {
    method: "POST",
    body: new URLSearchParams(body),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    signal: context.signal,
    redirect: "error",
  });
}
function reportedIdentity(token: unknown): { email?: string; subject?: string } {
  if (typeof token !== "string") {
    return {};
  }
  try {
    const claims = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    // Provider-reported metadata only: these claims never authorize requests.
    return {
      ...(typeof claims.email === "string" ? { email: claims.email } : {}),
      ...(typeof claims.sub === "string" ? { subject: claims.sub } : {}),
    };
  } catch {
    return {};
  }
}
function credentials(
  data: Record<string, unknown>,
  previous?: CredentialState,
): Result<CredentialState> {
  if (
    typeof data.access_token !== "string" ||
    !data.access_token.trim() ||
    (data.token_type !== undefined && String(data.token_type).toLowerCase() !== "bearer") ||
    typeof data.expires_in !== "number" ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0
  ) {
    return fail("provider-error", "xAI returned invalid token credentials.");
  }
  return ok({
    provider: "xai",
    authenticatedAt: previous?.authenticatedAt ?? new Date().toISOString(),
    credentials: {
      ...previous?.credentials,
      accessToken: data.access_token,
      ...(typeof data.id_token === "string" && data.id_token
        ? { idToken: data.id_token, ...reportedIdentity(data.id_token) }
        : {}),
      refreshToken:
        typeof data.refresh_token === "string" && data.refresh_token
          ? data.refresh_token
          : (previous?.credentials.refreshToken ?? null),
      expiresAt: Date.now() + data.expires_in * 1000,
    },
  });
}
export const xai: ProviderAdapter = {
  descriptor: {
    id: "xai",
    name: "xAI",
    authMethods: ["device", "api-key"],
    endpoints: [
      "models",
      "chat.completions",
      "responses",
      "images",
      "videos",
      "count_tokens",
      "responses.compact",
      "responses.websocket",
      "audio",
    ],
    quota: true,
    modelDiscovery: "catalog",
  },
  async beginAuth(context, options) {
    if (options?.method === "callback") {
      return fail("unsupported", "xAI uses device authorization.");
    }
    try {
      const endpoints = await discovery(context);
      const response = await post(endpoints.device, { client_id: clientID, scope }, context);
      const data = (await response.json()) as Record<string, unknown>;
      if (
        !response.ok ||
        typeof data.device_code !== "string" ||
        !data.device_code ||
        typeof data.user_code !== "string" ||
        typeof data.expires_in !== "number" ||
        data.expires_in <= 0
      ) {
        return fail("provider-error", "xAI returned an invalid device authorization.");
      }
      const url = trustedEndpoint(data.verification_uri_complete ?? data.verification_uri);
      const deviceCode = data.device_code;
      return ok(
        createDeviceSession({
          url,
          userCode: data.user_code,
          expiresInSeconds: Math.min(data.expires_in, 1800),
          intervalSeconds: typeof data.interval === "number" ? Math.max(5, data.interval) : 5,
          signal: context.signal,
          async poll(signal) {
            const response = await post(
              endpoints.token,
              {
                grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                client_id: clientID,
                device_code: deviceCode,
              },
              { ...context, signal },
            );
            const data = (await response.json()) as Record<string, unknown>;
            if (data.error === "authorization_pending") {
              return { pending: true };
            }
            if (data.error === "slow_down") {
              return { pending: true, slowDown: true };
            }
            if (!response.ok) {
              return fail(
                data.error === "expired_token" ? "auth-expired" : "auth-denied",
                "xAI authorization was not completed.",
              );
            }
            const result = credentials(data);
            if (result.ok) {
              result.value.credentials.tokenEndpoint = endpoints.token;
            }
            return result;
          },
        }),
      );
    } catch {
      return fail(
        context.signal.aborted ? "cancelled" : "provider-error",
        "Could not start xAI authorization.",
        true,
      );
    }
  },
  async connect(input) {
    if (input.kind !== "api-key" || !input.apiKey.trim()) {
      return fail("invalid-state", "A nonempty xAI API key is required.");
    }
    if (input.baseURL || input.headers) {
      return fail(
        "unsupported",
        "Use OpenAI-compatible setup for custom xAI endpoints or headers.",
      );
    }
    return ok({
      provider: "xai",
      authenticatedAt: new Date().toISOString(),
      credentials: { apiKey: input.apiKey },
    });
  },
  async checkAuth(state, context, options) {
    if (typeof state.credentials.apiKey === "string" && state.credentials.apiKey.trim()) {
      if (options?.validate === false) {
        return ok(state);
      }
      try {
        const response = await context.fetch("https://api.x.ai/v1/models", {
          headers: { Authorization: `Bearer ${state.credentials.apiKey}` },
          signal: context.signal,
          redirect: "error",
        });
        if (response.status === 429)
          return rateLimitFailure(response, "xAI API key validation was rate limited.");
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) {
          return fail("auth-required", "xAI API key is invalid.");
        }
        if (!response.ok) {
          return fail("provider-error", "Could not validate xAI API key.", true);
        }
        return ok(state);
      } catch {
        return fail("network-error", "Could not validate xAI credentials.", true);
      }
    }
    if (
      typeof state.credentials.accessToken !== "string" ||
      !state.credentials.accessToken.trim()
    ) {
      return fail("auth-required", "xAI login is required.");
    }
    if (
      !options?.forceRefresh &&
      typeof state.credentials.expiresAt === "number" &&
      state.credentials.expiresAt > Date.now() + 300_000
    ) {
      return ok(state);
    }
    if (typeof state.credentials.refreshToken !== "string" || !state.credentials.refreshToken) {
      return fail("auth-required", "xAI login has expired.");
    }
    try {
      const token = state.credentials.tokenEndpoint
        ? trustedEndpoint(state.credentials.tokenEndpoint)
        : (await discovery(context)).token;
      const response = await post(
        token,
        {
          grant_type: "refresh_token",
          client_id: clientID,
          refresh_token: state.credentials.refreshToken,
        },
        context,
      );
      if (!response.ok) {
        if (response.status === 429)
          return rateLimitFailure(response, "xAI token refresh was rate limited.");
        const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
        const revoked =
          response.status === 401 || response.status === 403 || data?.error === "invalid_grant";
        return fail(
          revoked ? "auth-required" : "provider-error",
          "Could not refresh xAI login.",
          response.status >= 500,
        );
      }
      return credentials((await response.json()) as Record<string, unknown>, state);
    } catch {
      return fail("network-error", "Could not refresh xAI login.", true);
    }
  },
  async getAccount(state) {
    return ok({
      id: typeof state.credentials.subject === "string" ? state.credentials.subject : null,
      email: typeof state.credentials.email === "string" ? state.credentials.email : null,
      plan: null,
      isFree: null,
      lastAuthenticatedAt: state.authenticatedAt,
    });
  },
  async getQuota(state, context) {
    if (state.credentials.apiKey) return quota([], false);
    const token = state.credentials.accessToken;
    if (typeof token !== "string" || !token) return fail("auth-required", "xAI login is required.");
    const version = clientVersion("xai");
    const h: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "x-xai-token-auth": "xai-grok-cli",
      "x-grok-client-version": version,
      "user-agent": `grok-pager/${version} grok-shell/${version} (macos; aarch64)`,
      accept: "*/*",
    };
    if (typeof state.credentials.subject === "string") h["x-userid"] = state.credentials.subject;
    const results = await Promise.all(
      ["?format=credits", ""].map((suffix) =>
        quotaJSON(context, `https://cli-chat-proxy.grok.com/v1/billing${suffix}`, { headers: h }),
      ),
    );
    if (context.signal.aborted) return fail("cancelled", "Quota request cancelled.");
    if (results.every((result) => !result.ok)) {
      const limited = results.find((result) => result.error.code === "rate-limited");
      if (!limited) return results[0];
      const wait = Math.max(...results.map((result) => result.error.retryAfterSeconds ?? -1));
      return wait < 0
        ? limited
        : { ok: false, error: { ...limited.error, retryAfterSeconds: wait } };
    }
    const configs = results.flatMap((result) => (result.ok ? [record(result.value.config)] : []));
    const summaries = configs.map((config) => {
      const period = record(config.currentPeriod ?? config.current_period);
      const rawType = typeof period.type === "string" ? period.type.trim() : "";
      const type = rawType.toLowerCase();
      const usedPercent = number(config.creditUsagePercent ?? config.credit_usage_percent);
      const products = config.productUsage ?? config.product_usage;
      const usageBreakdown = Array.isArray(products)
        ? products.flatMap((value, index) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) return [];
            const product = record(value);
            return [
              {
                name:
                  typeof product.product === "string" && product.product.trim()
                    ? product.product.trim()
                    : `Product ${index + 1}`,
                usedPercent: percent(number(product.usagePercent ?? product.usage_percent)),
              },
            ];
          })
        : [];
      // Usage and dates stay in one response: monthly spending must never fill a weekly gap.
      const weekly =
        type.includes("weekly") ||
        (!type.includes("monthly") && (usedPercent !== null || usageBreakdown.length > 0));
      const resetsAt = resetTimestamp(
        period.end ?? config.billingPeriodEnd ?? config.billing_period_end,
      );
      const start = resetTimestamp(
        period.start ?? config.billingPeriodStart ?? config.billing_period_start,
      );
      const durationSeconds =
        start && resetsAt && Date.parse(resetsAt) > Date.parse(start)
          ? (Date.parse(resetsAt) - Date.parse(start)) / 1000
          : null;
      return { config, rawType, weekly, usedPercent, usageBreakdown, resetsAt, durationSeconds };
    });
    const active = summaries.find((summary) => summary.weekly);
    const usageBreakdown =
      summaries.find((summary) => summary.usageBreakdown.length)?.usageBreakdown ?? [];
    const windows: QuotaWindow[] =
      active && (active.usedPercent !== null || active.resetsAt || usageBreakdown.length)
        ? [
            window(active.rawType || "weekly", {
              id: "weekly",
              durationSeconds: active.durationSeconds,
              remainingPercent: percent(
                active.usedPercent === null ? null : 100 - active.usedPercent,
              ),
              resetsAt: active.resetsAt,
            }),
          ]
        : [];
    const cents = (value: unknown) => number(record(value).val ?? value);
    const amount = (camel: string, snake = camel): number | null => {
      for (const config of configs) {
        const value = cents(config[camel] ?? config[snake]);
        if (value !== null) return value;
      }
      return null;
    };
    const limit = amount("monthlyLimit", "monthly_limit");
    const used = amount("used");
    const cap = amount("onDemandCap", "on_demand_cap");
    const explicitExtra = amount("onDemandUsed", "on_demand_used");
    const extra =
      explicitExtra ?? (used !== null && limit !== null ? Math.max(0, used - limit) : null);
    const end =
      summaries
        .filter(
          ({ config, weekly }) =>
            !weekly ||
            cents(config.monthlyLimit ?? config.monthly_limit) !== null ||
            cents(config.used) !== null,
        )
        .map(({ config }) => resetTimestamp(config.billingPeriodEnd ?? config.billing_period_end))
        .find((value) => value !== null) ?? null;
    const prepaid = amount("prepaidBalance", "prepaid_balance");
    const balances: QuotaBalance[] = [];
    const budget = (name: string, limit: number | null, used: number | null): QuotaBalance => ({
      id: name,
      name,
      limit,
      remaining: limit !== null && used !== null ? Math.max(0, limit - used) : null,
      remainingPercent:
        limit !== null && limit > 0 && used !== null ? percent(100 - (used / limit) * 100) : null,
      unit: "usd-cents",
      resetsAt: end,
    });
    if (
      (limit !== null || used !== null || end !== null) &&
      !(windows.length && limit === 0 && used === 0)
    ) {
      balances.push(budget("monthly", limit, used));
    }
    if (cap !== null || explicitExtra !== null) balances.push(budget("on-demand", cap, extra));
    if (prepaid !== null)
      balances.push({
        id: "prepaid",
        name: "prepaid",
        remaining: prepaid,
        limit: null,
        remainingPercent: null,
        unit: "usd-cents",
        resetsAt: null,
      });
    const warnings = results.flatMap((result, index) =>
      result.ok
        ? []
        : [
            {
              source: index === 0 ? "weekly-billing" : "monthly-billing",
              message: result.error.message,
            },
          ],
    );
    if (!windows.length && !balances.length && !usageBreakdown.length) {
      const failure = results.find((result) => !result.ok);
      return failure && !failure.ok
        ? failure
        : fail("provider-error", "xAI returned no quota or billing data.");
    }
    return quota(windows, true, {
      ...(balances.length ? { balances } : {}),
      ...(usageBreakdown.length ? { usageBreakdown } : {}),
      ...(warnings.length ? { warnings } : {}),
    });
  },
  async listModels() {
    return ok(models.map((id) => ({ id, object: "model" as const, created: 0, owned_by: "xai" })));
  },
  async openResponsesSocket(state, context) {
    const token = state.credentials.apiKey ?? state.credentials.accessToken;
    if (typeof token !== "string" || !token)
      return fail("auth-required", "xAI authentication required.");
    const h = new Headers({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
    const conversation =
      context.socketHeaders?.get("x-grok-conv-id") ?? context.socketHeaders?.get("session-id");
    if (conversation) h.set("x-grok-conv-id", conversation);
    return connectResponsesSocket(
      "https://api.x.ai/v1",
      h,
      context.signal,
      context.websocketConnection,
      "xai",
    );
  },
  async execute(request, state, context) {
    if (
      ["/v1/chat/completions/count_tokens", "/v1/messages/count_tokens"].includes(
        new URL(request.url).pathname,
      )
    )
      return estimateTokens(request);
    const path = new URL(request.url).pathname.replace(/^\/v1/, "");
    if (
      request.method === "POST" &&
      ["/responses", "/chat/completions"].includes(path) &&
      context.managedResponses
    )
      return context.managedResponses(request, state);
    if (
      request.method === "POST" &&
      ["/responses", "/responses/compact", "/chat/completions"].includes(path) &&
      context.responsesHTTP
    )
      return context.responsesHTTP(request, state);
    const apiKey = typeof state.credentials.apiKey === "string" ? state.credentials.apiKey : null;
    const token = apiKey ?? state.credentials.accessToken;
    if (typeof token !== "string" || !token) {
      return protocolError("xAI authentication required.", 401);
    }
    const base = apiKey ? "https://api.x.ai/v1" : "https://cli-chat-proxy.grok.com/v1";
    const headers = new Headers({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      Connection: "Keep-Alive",
    });
    const incoming = request.headers;
    const conversation = incoming.get("x-grok-conv-id") ?? incoming.get("session-id");
    if (conversation) headers.set("x-grok-conv-id", conversation);
    if (!apiKey) {
      headers.set("X-XAI-Token-Auth", "xai-grok-cli");
      headers.set("x-grok-client-version", clientVersion("xai"));
      headers.set("x-grok-client-identifier", "grok-shell");
      headers.set("x-authenticateresponse", "authenticate-response");
      headers.set("User-Agent", `xai-grok-workspace/${clientVersion("xai")}`);
    }
    if (path === "/audio/speech" || path === "/tts")
      return executeSpeech(
        request,
        new Headers({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" }),
        context,
      );
    if (path === "/responses/compact") {
      if (request.method !== "POST") return protocolError("Compaction requires POST", 405);
      const body = (await request.json()) as Record<string, unknown>;
      if (body.stream) return protocolError("Streaming compact is unsupported");
      return context.fetch("https://api.x.ai/v1/responses/compact", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([request.signal, context.signal]),
        redirect: "error",
      });
    }
    if (path === "/videos" || path.startsWith("/videos/")) {
      return executeVideo(request, base, headers, context);
    }
    if (path === "/chat/completions" || path === "/responses") {
      return (path === "/chat/completions" ? executeChat : executeOpenAI)(
        request,
        async (body, signal) => {
          // CPA always consumes Responses SSE upstream, including nonstream SDK calls.
          headers.set("Accept", "text/event-stream");
          const native: Record<string, unknown> = { ...body, stream: true };
          if (context.captureReasoning)
            native.include = [
              ...new Set([
                ...(Array.isArray(body.include) ? body.include : []),
                "reasoning.encrypted_content",
              ]),
            ];
          for (const key of [
            "previous_response_id",
            "prompt_cache_retention",
            "safety_identifier",
            "stream_options",
            "stop",
          ])
            delete native[key];
          const response = await context.fetch(`${base}/responses`, {
            method: "POST",
            headers,
            body: JSON.stringify(native),
            signal: AbortSignal.any([signal, context.signal]),
            redirect: "error",
          });
          return body.stream ? response : normalizeResponsesResponse(response, signal);
        },
      );
    }
    if (!["/images/generations", "/images/edits"].includes(path)) {
      return protocolError("Unsupported xAI endpoint.", 404);
    }
    headers.set("Content-Type", request.headers.get("Content-Type") ?? "application/json");
    return context.fetch(`${base}${path}`, {
      method: request.method,
      headers,
      body: await request.arrayBuffer(),
      signal: AbortSignal.any([request.signal, context.signal]),
      redirect: "error",
    });
  },
};

export function createProvider(): ProviderAdapter {
  return xai;
}
