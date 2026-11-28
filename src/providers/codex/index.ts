import { randomUUID } from "node:crypto";
import { connectResponsesSocket } from "../../protocols/websocket.js";
import { estimateTokens } from "../../protocols/tokens.js";
import { executeImages } from "./images.js";
import { createPKCE, createOAuthSession } from "../../auth/oauth.js";
import { createDeviceSession } from "../../auth/device.js";
import { executeChat, normalizeResponsesResponse } from "../../protocols/responses.js";
import type { ProviderAdapter, CredentialState, ProviderContext, JsonValue } from "../contract.js";
import type { Result, QuotaWindow, QuotaBalance, Model } from "../../types.js";
import { number, timestamp, window, record, percent, quota, quotaJSON } from "../quota.js";
import { ok, fail } from "../../result.js";
import { rateLimitFailure } from "../../http.js";
import { protocolError } from "../../protocols/openai.js";

const clientVersion = "0.163.0";
const userAgent = `codex-tui/${clientVersion} (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; ${clientVersion})`;
const clientID = "app_EMoamEEZ73f0CkXaXp7hrann";
const redirect = "http://localhost:1455/auth/callback";
const base = "https://chatgpt.com/backend-api/codex";
const tokenURL = "https://auth.openai.com/oauth/token";
const str = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
function claims(token: unknown): Record<string, any> {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1]!, "base64url").toString());
  } catch {
    return {};
  }
}
function endpoint(state: CredentialState): string | null {
  try {
    const url = new URL(String(state.credentials.baseURL ?? base));
    if (url.username || url.password || url.search || url.hash) {
      return null;
    }
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) {
      return null;
    }
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}
function headers(state: CredentialState, caller?: Headers): Headers {
  const h = new Headers({
    Authorization: `Bearer ${state.credentials.access_token ?? state.credentials.apiKey}`,
    originator: "codex-tui",
    "User-Agent": userAgent,
    Accept: "application/json",
  });
  for (const name of [
    "x-codex-beta-features",
    "version",
    "x-codex-turn-metadata",
    "x-codex-turn-state",
    "x-client-request-id",
    "x-request-id",
    "x-codex-window-id",
    "thread-id",
    "session-id",
    "x-openai-internal-codex-responses-lite",
    "originator",
  ]) {
    const value = caller?.get(name);
    if (value) {
      h.set(name, value);
    }
  }
  const account = str(
    claims(state.credentials.id_token)["https://api.openai.com/auth"]?.chatgpt_account_id,
  );
  if (account) {
    h.set("ChatGPT-Account-ID", account);
  }
  // Upstream default Codex policy is applied after caller/credential headers.
  h.set("User-Agent", userAgent);
  h.set("Originator", "codex-tui");
  return h;
}
function network<T>(context: ProviderContext): Result<T> {
  return context.signal.aborted
    ? fail("cancelled", "Codex operation cancelled")
    : fail("network-error", "Could not reach Codex", true);
}
async function token(
  form: Record<string, string>,
  context: ProviderContext,
  previous?: CredentialState,
): Promise<Result<CredentialState>> {
  try {
    const response = await context.fetch(tokenURL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: clientID, ...form }),
      signal: context.signal,
    });
    if (!response.ok) {
      if (response.status === 429)
        return rateLimitFailure(response, "Codex token exchange was rate limited.");
      await response.body?.cancel().catch(() => {});
      return fail(
        response.status === 400 || response.status === 401 ? "auth-required" : "provider-error",
        `Codex token exchange failed (${response.status})`,
        response.status >= 500,
      );
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (!str(data.access_token) || typeof data.expires_in !== "number" || data.expires_in <= 0) {
      return fail("provider-error", "Codex returned an invalid token response");
    }
    const credentials = {
      ...previous?.credentials,
      access_token: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    } as Record<string, JsonValue>;
    for (const key of ["refresh_token", "id_token"]) {
      if (str(data[key])) {
        credentials[key] = data[key] as string;
      }
    }
    return ok({
      provider: "codex",
      authenticatedAt: previous?.authenticatedAt ?? new Date().toISOString(),
      credentials,
    });
  } catch {
    return network(context);
  }
}
async function read(
  url: string,
  state: CredentialState,
  context: ProviderContext,
): Promise<Result<Record<string, any>>> {
  try {
    const response = await context.fetch(url, { headers: headers(state), signal: context.signal });
    if (!response.ok) {
      if (response.status === 429)
        return rateLimitFailure(response, "Codex request was rate limited.");
      await response.body?.cancel().catch(() => {});
      return fail(
        response.status === 401 || response.status === 403 ? "auth-required" : "provider-error",
        `Codex request failed (${response.status})`,
        response.status >= 500,
      );
    }
    return ok(await response.json());
  } catch {
    return network(context);
  }
}
export const codex: ProviderAdapter = {
  descriptor: {
    id: "codex",
    name: "Codex",
    authMethods: ["callback", "device", "api-key"],
    endpoints: [
      "models",
      "responses",
      "chat.completions",
      "images",
      "count_tokens",
      "responses.compact",
      "responses.websocket",
    ],
    quota: true,
    modelDiscovery: "catalog",
  },
  async beginAuth(context, options) {
    if (options?.method === "device") {
      try {
        const response = await context.fetch(
          "https://auth.openai.com/api/accounts/deviceauth/usercode",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ client_id: clientID }),
            signal: context.signal,
          },
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return fail("provider-error", `Codex device login failed (${response.status})`);
        }
        const data = (await response.json()) as Record<string, any>;
        const userCode = str(data.user_code) ?? str(data.usercode);
        if (!userCode || !str(data.device_auth_id)) {
          return fail("provider-error", "Codex returned invalid device credentials");
        }
        return ok(
          createDeviceSession<CredentialState>({
            url: "https://auth.openai.com/codex/device",
            userCode,
            expiresInSeconds: 900,
            intervalSeconds: Math.max(Number(data.interval) || 5, 1),
            signal: context.signal,
            async poll(signal) {
              const local = { ...context, signal };
              const response = await context.fetch(
                "https://auth.openai.com/api/accounts/deviceauth/token",
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    device_auth_id: data.device_auth_id,
                    user_code: userCode,
                  }),
                  signal,
                },
              );
              if ([403, 404].includes(response.status)) {
                await response.body?.cancel().catch(() => {});
                return { pending: true };
              }
              if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                return fail(
                  "provider-error",
                  `Codex device polling failed (${response.status})`,
                  response.status >= 500,
                );
              }
              const code = (await response.json()) as Record<string, any>;
              if (!str(code.authorization_code) || !str(code.code_verifier)) {
                return fail("provider-error", "Codex returned invalid device authorization");
              }
              return token(
                {
                  grant_type: "authorization_code",
                  code: code.authorization_code,
                  code_verifier: code.code_verifier,
                  redirect_uri: "https://auth.openai.com/deviceauth/callback",
                },
                local,
              );
            },
          }),
        );
      } catch {
        return network(context);
      }
    }
    const { verifier, state, challenge } = createPKCE();
    const url = new URL("https://auth.openai.com/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: clientID,
      response_type: "code",
      redirect_uri: redirect,
      scope: "openid email profile offline_access",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: "login",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
    }).toString();
    return ok(
      createOAuthSession({
        url: url.toString(),
        redirectURI: redirect,
        state,
        expiresInSeconds: 300,
        signal: context.signal,
        exchange: (code, signal) =>
          token(
            {
              grant_type: "authorization_code",
              code,
              code_verifier: verifier,
              redirect_uri: redirect,
            },
            { ...context, signal },
          ),
      }),
    );
  },
  async connect(input) {
    if (input.kind !== "api-key") {
      return fail("unsupported", "Codex supports API keys or OAuth");
    }
    if (!input.apiKey.trim()) {
      return fail("auth-required", "An API key is required");
    }
    const state: CredentialState = {
      provider: "codex",
      authenticatedAt: new Date().toISOString(),
      credentials: { apiKey: input.apiKey, baseURL: input.baseURL ?? base },
    };
    const url = endpoint(state);
    if (!url) {
      return fail(
        "invalid-state",
        "Codex endpoint must use HTTPS or loopback HTTP without embedded credentials, query, or fragment",
      );
    }
    state.credentials.baseURL = url;
    return ok(state);
  },
  async checkAuth(state, context, options) {
    const url = endpoint(state);
    if (!url) {
      return fail("invalid-state", "Invalid Codex endpoint");
    }
    if (str(state.credentials.apiKey)) {
      if (options?.validate === false) {
        return ok(state);
      }
      const result = await read(`${url}/models?client_version=${clientVersion}`, state, context);
      return result.ok ? ok(state) : result;
    }
    if (!str(state.credentials.access_token)) {
      return fail("auth-required", "Codex login is required");
    }
    let current = state;
    if (
      options?.forceRefresh ||
      typeof state.credentials.expiresAt !== "number" ||
      state.credentials.expiresAt <= Date.now() + 30_000
    ) {
      if (!str(state.credentials.refresh_token)) {
        return fail("auth-required", "Codex login has expired");
      }
      const refreshed = await token(
        {
          grant_type: "refresh_token",
          refresh_token: String(state.credentials.refresh_token),
          scope: "openid profile email",
        },
        context,
        state,
      );
      if (!refreshed.ok) {
        return refreshed;
      }
      current = refreshed.value;
    }
    if (options?.validate) {
      const result = await read(`${url}/models?client_version=${clientVersion}`, current, context);
      if (!result.ok) {
        return result;
      }
    }
    return ok(current);
  },
  async getAccount(state) {
    const jwt = claims(state.credentials.id_token);
    const auth = jwt["https://api.openai.com/auth"] ?? {};
    const plan = str(auth.chatgpt_plan_type);
    return ok({
      id: str(auth.chatgpt_account_id),
      email: str(jwt.email),
      plan,
      isFree: plan ? plan === "free" : null,
      lastAuthenticatedAt: state.authenticatedAt,
    });
  },
  async getQuota(state, context) {
    if (state.credentials.apiKey) {
      return ok({ supported: false, checkedAt: new Date().toISOString(), windows: [] });
    }
    const result = await quotaJSON(context, "https://chatgpt.com/backend-api/wham/usage", {
      headers: headers(state),
    });
    if (!result.ok) return result;
    const windows: QuotaWindow[] = [];
    const now = Date.now();
    const add = (value: unknown, scope: string, idPrefix: string) => {
      const rate = record(value);
      const asWindow = (candidate: unknown): Record<string, unknown> | undefined =>
        candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
          ? record(candidate)
          : undefined;
      const primary = asWindow(rate.primary_window ?? rate.primaryWindow);
      const secondary = asWindow(rate.secondary_window ?? rate.secondaryWindow);
      const candidates = [primary, secondary].filter((candidate) => candidate !== undefined);
      const duration = (candidate: Record<string, unknown>) =>
        number(candidate.limit_window_seconds ?? candidate.limitWindowSeconds);
      const monthly = (candidate: Record<string, unknown>) => {
        const seconds = duration(candidate);
        return seconds !== null && seconds >= 28 * 86400 && seconds <= 31 * 86400;
      };
      // Classify by the reported duration before falling back to legacy ordering.
      let fiveHour = candidates.find((candidate) => duration(candidate) === 18000);
      let longWindow = candidates.find(
        (candidate) => duration(candidate) === 604800 || monthly(candidate),
      );
      if (!fiveHour && primary !== longWindow) fiveHour = primary;
      if (!longWindow && secondary !== fiveHour) longWindow = secondary;
      for (const [candidate, fallbackName] of [
        [fiveHour, "5-hour"],
        [longWindow, "weekly"],
      ] as const) {
        if (!candidate) continue;
        const seconds = duration(candidate);
        let resetsAt: string | null = null;
        for (const raw of [candidate.reset_at, candidate.resetAt]) {
          const numeric = number(raw);
          resetsAt =
            numeric !== null
              ? numeric > 0
                ? timestamp(numeric < 1e11 ? numeric : numeric / 1000)
                : null
              : timestamp(raw);
          if (resetsAt) break;
        }
        const resetAfter = number(candidate.reset_after_seconds ?? candidate.resetAfterSeconds);
        if (!resetsAt && resetAfter !== null && resetAfter > 0)
          resetsAt = timestamp(now / 1000 + resetAfter);
        const used = number(candidate.used_percent ?? candidate.usedPercent);
        const exhausted =
          (rate.limit_reached ?? rate.limitReached) === true || rate.allowed === false;
        const name = monthly(candidate) ? "monthly" : fallbackName;
        windows.push(
          window(name, {
            id: `${idPrefix}-${name}`,
            scope,
            durationSeconds: seconds !== null && seconds > 0 ? seconds : null,
            remainingPercent:
              used !== null ? percent(100 - used) : exhausted && resetsAt ? 0 : null,
            resetsAt,
          }),
        );
      }
    };
    add(result.value.rate_limit ?? result.value.rateLimit, "codex", "codex");
    add(
      result.value.code_review_rate_limit ?? result.value.codeReviewRateLimit,
      "code-review",
      "code-review",
    );
    const additional = result.value.additional_rate_limits ?? result.value.additionalRateLimits;
    if (Array.isArray(additional)) {
      additional.forEach((value, index) => {
        const limit = record(value);
        const scope =
          str(limit.limit_name ?? limit.limitName)?.trim() ||
          str(limit.metered_feature ?? limit.meteredFeature)?.trim() ||
          `additional-${index + 1}`;
        add(limit.rate_limit ?? limit.rateLimit, scope, `additional-${index}`);
      });
    }
    const credits = record(result.value.credits);
    const rawBalance =
      typeof credits.balance === "number" || typeof credits.balance === "string"
        ? String(credits.balance).trim()
        : "";
    const balance = /^\d+(?:\.\d+)?$/.test(rawBalance) ? number(rawBalance) : null;
    const balances: QuotaBalance[] =
      balance !== null || credits.unlimited === true
        ? [
            {
              id: "credits",
              name: "credits",
              remaining: balance,
              remainingPercent: null,
              limit: null,
              unit: "credits",
              resetsAt: null,
              unlimited: credits.unlimited === true,
            },
          ]
        : [];
    return quota(windows, true, { balances });
  },
  async listModels(state, context) {
    const url = endpoint(state);
    if (!url) {
      return fail("invalid-state", "Invalid Codex endpoint");
    }
    if (!state.credentials.apiKey && context.codexModels) {
      const auth = claims(state.credentials.id_token)["https://api.openai.com/auth"] ?? {};
      return ok(await context.codexModels(str(auth.chatgpt_plan_type) ?? "", context.signal));
    }
    const result = await read(`${url}/models?client_version=${clientVersion}`, state, context);
    if (!result.ok) {
      return result;
    }
    const models = result.value.models ?? result.value.data;
    if (!Array.isArray(models)) {
      return fail("provider-error", "Codex returned an invalid model catalog");
    }
    return ok(
      models.flatMap((model: any): Model[] => {
        const id = str(model.slug) ?? str(model.id);
        return id
          ? [
              {
                id,
                object: "model",
                created: typeof model.created === "number" ? model.created : 0,
                owned_by: "codex",
              },
            ]
          : [];
      }),
    );
  },
  async openResponsesSocket(state, context) {
    const url = endpoint(state);
    if (!url) return fail("invalid-state", "Invalid Codex endpoint.");
    const incoming = context.socketHeaders;
    const h = new Headers({
      Authorization: `Bearer ${state.credentials.access_token ?? state.credentials.apiKey}`,
    });
    for (const name of [
      "x-codex-beta-features",
      "x-codex-turn-state",
      "x-codex-turn-metadata",
      "x-client-request-id",
      "x-responsesapi-include-timing-metrics",
      "version",
      "x-openai-internal-codex-responses-lite",
      "conversation_id",
    ]) {
      const value = incoming?.get(name);
      if (value) h.set(name, value);
    }
    const beta = incoming?.get("OpenAI-Beta");
    h.set(
      "OpenAI-Beta",
      beta?.includes("responses_websockets=") ? beta : "responses_websockets=2026-02-06",
    );
    // Session fallback is computed before upstream's final identity policy.
    const selectedUA = incoming?.get("user-agent") ?? (state.credentials.apiKey ? "" : userAgent);
    const sessionId =
      incoming?.get("session-id") ??
      incoming?.get("session_id") ??
      (selectedUA.includes("Mac OS") ? randomUUID() : null);
    if (sessionId) h.set("session_id", sessionId);
    const account = headers(state).get("ChatGPT-Account-ID");
    if (!state.credentials.apiKey && account) h.set("ChatGPT-Account-ID", account);
    h.set("User-Agent", userAgent);
    h.set("Originator", "codex-tui");
    return connectResponsesSocket(url, h, context.signal, context.websocketConnection, "codex");
  },
  async execute(request, state, context) {
    if (
      ["/v1/chat/completions/count_tokens", "/v1/messages/count_tokens"].includes(
        new URL(request.url).pathname,
      )
    )
      return estimateTokens(request);
    const url = endpoint(state);
    if (!url) {
      return protocolError("Invalid Codex endpoint");
    }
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
    if (request.method === "POST" && ["/images/generations", "/images/edits"].includes(path)) {
      return executeImages(request, url, headers(state, request.headers), context);
    }
    if (path === "/chat/completions") {
      return executeChat(request, async (body, signal) =>
        codex.execute(
          new Request("https://internal/v1/responses", {
            method: "POST",
            body: JSON.stringify(body),
            signal,
            headers: request.headers,
          }),
          state,
          context,
        ),
      );
    }
    if (request.method !== "POST" || !["/responses", "/responses/compact"].includes(path)) {
      return protocolError("Codex supports Responses and Responses compact", 404);
    }
    const body = (await request.json()) as Record<string, any>;
    if (path === "/responses/compact" && body.stream) {
      return protocolError("Codex compact does not support streaming");
    }
    body.instructions ??= "";
    if (typeof body.input === "string") {
      body.input = [
        { type: "message", role: "user", content: [{ type: "input_text", text: body.input }] },
      ];
    }
    if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (item.role === "system") {
          item.role = "developer";
        }
        if (
          item.type === "function_call" &&
          typeof item.arguments === "string" &&
          !item.arguments.trim()
        ) {
          item.arguments = "{}";
        }
      }
    }
    const stream = body.stream === true;
    if (path === "/responses") {
      body.store = false;
      body.stream = true;
      body.parallel_tool_calls ??= true;
      body.include = [
        ...new Set([
          ...(Array.isArray(body.include) ? body.include : []),
          "reasoning.encrypted_content",
        ]),
      ];
      for (const field of [
        "max_output_tokens",
        "max_completion_tokens",
        "temperature",
        "top_p",
        "previous_response_id",
        "generate",
        "truncation",
        "prompt_cache_options",
        "prompt_cache_retention",
        "safety_identifier",
        "stream_options",
        "user",
      ]) {
        delete body[field];
      }
      if (body.service_tier === "fast") {
        body.service_tier = "priority";
      }
      if (!["priority", "ultrafast"].includes(body.service_tier)) {
        delete body.service_tier;
      }
    }
    const h = headers(state, request.headers);
    h.set("Content-Type", "application/json");
    h.set("Accept", path === "/responses" ? "text/event-stream" : "application/json");
    const response = await context.fetch(`${url}${path}`, {
      method: "POST",
      headers: h,
      body: JSON.stringify(body),
      signal: AbortSignal.any([request.signal, context.signal]),
    });
    if (!response.ok || stream || path !== "/responses") {
      return response;
    }
    return normalizeResponsesResponse(
      response,
      AbortSignal.any([request.signal, context.signal]),
      true,
    );
  },
};
export const createProvider = (): ProviderAdapter => codex;
