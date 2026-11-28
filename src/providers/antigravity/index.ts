import { collectGeminiStream } from "../../protocols/gemini.js";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fail, ok } from "../../result.js";
import type { ProviderError, Result, QuotaWindow } from "../../types.js";
import type { CredentialState, JsonValue, ProviderAdapter, ProviderContext } from "../contract.js";
import { executeGemini } from "../../protocols/gemini.js";
import { createOAuthSession, createPKCE } from "../../auth/oauth.js";
import { quota, quotaJSON, record, number, percent, resetTimestamp, window } from "../quota.js";
import {
  antigravityQuotaUserAgent,
  antigravityUserAgent,
  clientVersion,
} from "../client-versions.js";
import { prepareAntigravityRequest } from "./request.js";
import { protocolError, requestBody } from "../../protocols/openai.js";
import { discardResponse, retryAfterSeconds } from "../../http.js";

const clientId = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
// Public installed-application client credentials from CLIProxyAPI, not an account secret.
const clientSecret = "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";
const tokenURL = "https://oauth2.googleapis.com/token";
const daily = "https://daily-cloudcode-pa.googleapis.com/v1internal:";
const prod = "https://cloudcode-pa.googleapis.com/v1internal:";
const interactionsPaths = new Set([
  "/v1/interactions",
  "/v1beta/interactions",
  "/v1beta1/interactions",
]);

export function isAntigravityGenerationPath(path: string): boolean {
  return (
    interactionsPaths.has(path) ||
    path === "/v1/chat/completions" ||
    path === "/v1/responses" ||
    path === "/v1/responses/compact" ||
    /^\/(?:v1|v1beta)\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/.test(path)
  );
}

// Telemetry is intentionally off: this client never calls Clearcut
// (play.googleapis.com/log), listExperiments, or recordClientEvent, on any
// account tier — including subscriptions, where the product default is off.
type ObjectValue = Record<string, JsonValue>;
const object = (value: unknown): ObjectValue =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : {};
const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

// CLIProxyAPI v8.1.2: sessionId is FNV-1a-64 over the first user text plus the
// credential-scoped auth ID and a fixed domain suffix, rendered as a signed int64
// (helps.HashAntigravitySessionID + generateStableSessionIDFromContentsForAuth).
function fnv1a64Signed(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(input, "utf8")) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return (hash >= 0x8000000000000000n ? hash - 0x10000000000000000n : hash).toString();
}

function randomSessionID(): string {
  const value = randomBytes(8).readBigUInt64BE(0);
  return (value >= 0x8000000000000000n ? value - 0x10000000000000000n : value).toString();
}

function stableSessionID(request: Record<string, any>, authID: string): string {
  const contents = Array.isArray(request.contents) ? request.contents : [];
  for (const content of contents) {
    const entry = object(content);
    if (entry.role !== "user") continue;
    const parts = Array.isArray(entry.parts) ? (entry.parts as unknown[]) : [];
    for (const part of parts) {
      const partText = text(object(part).text);
      if (partText !== null) {
        return fnv1a64Signed(
          `${partText}\x00${authID}\x00cli-proxy-api:antigravity:content-session`,
        );
      }
    }
  }
  return randomSessionID();
}

// Stable per-credential auth ID for session-ID scoping (v8.1.2 scopes the derived
// session ID to the auth record; any stable per-credential string matches that).
function antigravityAuthID(credentials: Record<string, unknown>): string {
  const refresh = typeof credentials.refreshToken === "string" ? credentials.refreshToken : "";
  const access = typeof credentials.accessToken === "string" ? credentials.accessToken : "";
  return createHash("sha256").update(`${refresh}|${access}`).digest("hex").slice(0, 32);
}

// Mirrors CLIProxyAPI v8.1.2 helps.ApplyAntigravityAgentEnvelope: one
// cascade/trajectory pair per session ID with monotonically increasing stamps,
// so the fallback path (no native helper) emits the same envelope shape as the
// executor path.
interface AgentSession {
  cascade: string;
  trajectory: string;
  lastMillis: number;
}
const agentSessions = new Map<string, AgentSession>();
function agentProgress(contents: unknown): { turns: number; results: number } {
  let turns = 0;
  let results = 0;
  if (Array.isArray(contents))
    for (const content of contents) {
      const entry = object(content);
      const parts = Array.isArray(entry.parts) ? entry.parts : [];
      let generated = false;
      for (const part of parts) {
        const p = object(part);
        if (p.functionResponse !== undefined || p.function_response !== undefined) results++;
        else if (entry.role === "model") generated = true;
      }
      if (generated) turns++;
    }
  return { turns, results };
}
// CLIProxyAPI v8.1.2 SerializeAntigravityPayload canonical orders
// (helps/antigravity_payload_order.go): envelope
// project requestId request model userAgent requestType; request
// contents systemInstruction tools labels generationConfig sessionId; labels
// alphabetical. The native path emits exactly this; the fallback must too.
const REQUEST_KEY_ORDER = [
  "contents",
  "systemInstruction",
  "tools",
  "labels",
  "generationConfig",
  "sessionId",
];
function orderRequestKeys(request: Record<string, any>): Record<string, any> {
  const ordered: Record<string, any> = {};
  for (const key of REQUEST_KEY_ORDER) if (key in request) ordered[key] = request[key];
  for (const key of Object.keys(request))
    if (!REQUEST_KEY_ORDER.includes(key)) ordered[key] = request[key];
  return ordered;
}
function orderLabels(labels: Record<string, any>): Record<string, any> {
  const ordered: Record<string, any> = {};
  for (const key of Object.keys(labels).sort()) ordered[key] = labels[key];
  return ordered;
}

function applyAgentEnvelope(envelope: Record<string, any>, model: string): void {
  const request = object(envelope.request);
  const sessionID = typeof request.sessionId === "string" ? request.sessionId : "";
  let session = agentSessions.get(sessionID);
  if (!session) {
    session = { cascade: randomUUID(), trajectory: randomUUID(), lastMillis: 0 };
    agentSessions.set(sessionID, session);
    if (agentSessions.size > 4096) agentSessions.delete(agentSessions.keys().next().value!);
  }
  const stamp = Math.max(Date.now(), session.lastMillis + 1);
  session.lastMillis = stamp;
  const { turns, results } = agentProgress(request.contents);
  const lastStep = turns + results;
  const modelLower = model.toLowerCase();
  envelope.requestId = `agent/${session.cascade}/${stamp}/${session.trajectory}/${lastStep + 1}`;
  request.labels = orderLabels({
    cascade_id: session.cascade,
    root_cascade_id: session.cascade,
    trajectory_id: session.trajectory,
    request_id: `${session.trajectory}-${turns}`,
    last_step_index: String(lastStep),
    used_claude: String(modelLower.includes("claude")),
    used_claude_conservative: "false",
    used_non_gemini_model: String(!modelLower.includes("gemini")),
  });
}
// CLIProxyAPI v8.1.2 formatAntigravityCountTokensModel.
function countTokensModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  return /^(models|projects|publishers)\//.test(trimmed) ? trimmed : `models/${trimmed}`;
}
// Fallback envelope mirroring v8.1.2 geminiToAntigravityDocForAuth, including the
// canonical key order of SerializeAntigravityPayload (envelope:
// project requestId request model userAgent requestType).
function buildFallbackEnvelope(
  projectId: string,
  model: string,
  request: Record<string, any>,
  subscription: boolean,
): Record<string, any> {
  const isImage = model.includes("image");
  const requestType = isImage ? "image_gen" : "agent";
  // v8.1.2 only applies the reference key order to agent requests
  // (SerializeAntigravityPayload(doc, isAgent)); image_gen keeps the natural
  // doc order with requestId appended last.
  const envelope: Record<string, any> = isImage
    ? {
        project: projectId,
        request,
        model,
        userAgent: "antigravity",
        requestType,
        requestId: `image_gen/${Date.now()}/${randomUUID()}/12`,
      }
    : {
        project: projectId,
        requestId: `agent-${randomUUID()}`,
        request,
        model,
        userAgent: "antigravity",
        requestType,
      };
  if (requestType === "agent") {
    applyAgentEnvelope(envelope, model);
    // SerializeAntigravityPayload emits request keys in canonical order; labels
    // only exist after applyAgentEnvelope, so order once at the end.
    envelope.request = orderRequestKeys(envelope.request);
  }
  // Apply the same credit eligibility rule to both text and image requests.
  if (subscription) envelope.enabledCreditTypes = ["GOOGLE_ONE_AI"];
  return envelope;
}

async function json(
  context: ProviderContext,
  url: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<Result<ObjectValue>> {
  const signal =
    timeoutMs === undefined
      ? context.signal
      : AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
  try {
    signal.throwIfAborted();
    const response = await context.fetch(url, { ...init, signal });
    if (!response.ok) {
      if (url === tokenURL && response.status === 400) {
        try {
          const error: unknown = await response.json();
          if (object(error).error === "invalid_grant")
            return fail(
              "auth-required",
              "Google authorization has expired or been revoked; sign in again.",
            );
        } catch {
          /* Preserve the status-based error for malformed token errors. */
        }
      }
      void discardResponse(response);
      const retryAfter = retryAfterSeconds(response.headers);
      const error: ProviderError = {
        code:
          response.status === 401 || response.status === 403
            ? "auth-required"
            : response.status === 429
              ? "rate-limited"
              : "provider-error",
        message: `Antigravity request failed (${response.status}).`,
        retryable: response.status === 429 || response.status >= 500,
        status: response.status,
        ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
      };
      return { ok: false, error };
    }
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return fail("provider-error", "Antigravity returned an invalid response.");
    }
    return ok(object(value));
  } catch {
    return fail(
      context.signal.aborted ? "cancelled" : "network-error",
      context.signal.aborted ? "Operation cancelled." : "Could not reach Antigravity.",
      !context.signal.aborted,
    );
  }
}

function headers(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": antigravityUserAgent(),
  };
}

function project(value: ObjectValue): string | null {
  for (const key of ["cloudaicompanionProject", "projectId", "project"]) {
    const id = text(value[key]) ?? text(object(value[key]).id);
    if (id) {
      return id;
    }
  }
  return null;
}

// CLIProxyAPI v8.1.2 derives credit entitlement from the loadCodeAssist response:
// paidTier.availableCredits[] carries a GOOGLE_ONE_AI entry whose creditAmount is at
// least minimumCreditAmountForUsage. Mirror that as affirmative evidence.
function googleOneAICreditsAvailable(loadResponse: ObjectValue): boolean {
  const credits = object(loadResponse.paidTier).availableCredits;
  if (!Array.isArray(credits)) return false;
  for (const credit of credits) {
    const entry = object(credit);
    if (text(entry.creditType)?.toUpperCase() !== "GOOGLE_ONE_AI") continue;
    const amount = number(entry.creditAmount);
    const rawMinimum = entry.minimumCreditAmountForUsage;
    const minimum =
      rawMinimum == null || (typeof rawMinimum === "string" && !rawMinimum.trim())
        ? 0
        : number(rawMinimum);
    if (amount !== null && amount > 0 && minimum !== null && minimum >= 0 && amount >= minimum)
      return true;
  }
  return false;
}

function hasGoogleOneAICredits(credentials: Record<string, unknown>): boolean {
  return credentials.credits === true;
}

async function discover(
  accessToken: string,
  context: ProviderContext,
): Promise<Result<ObjectValue>> {
  const user = await json(context, "https://www.googleapis.com/oauth2/v2/userinfo?alt=json", {
    headers: headers(accessToken),
  });
  if (!user.ok) {
    return user;
  }
  if (!text(user.value.email)) {
    return fail("provider-error", "Google did not return an account email.");
  }
  const loadRequest = {
    method: "POST",
    headers: headers(accessToken),
    // The real client sends the full clientMetadata triple on this call.
    body: JSON.stringify({
      metadata: {
        ideType: "ANTIGRAVITY",
        ideName: "antigravity",
        ideVersion: clientVersion("antigravity"),
      },
    }),
  };
  const load = await json(context, `${daily}loadCodeAssist`, loadRequest);
  if (!load.ok) {
    return load;
  }
  let lastLoad = load.value;
  const currentTier = object(load.value.currentTier);
  let projectId = project(load.value);
  let onboardedTier: string | null = null;
  if (!projectId) {
    const tiers = Array.isArray(load.value.allowedTiers) ? load.value.allowedTiers.map(object) : [];
    const tier =
      text(tiers.find((value) => value.isDefault === true)?.id) ??
      text(currentTier.id) ??
      "free-tier";
    for (let attempt = 0; attempt < 5; attempt++) {
      const onboard = await json(
        context,
        `${daily}onboardUser`,
        {
          method: "POST",
          headers: {
            ...headers(accessToken),
            "user-agent": `${antigravityUserAgent()} google-api-nodejs-client/10.3.0`,
            "x-goog-api-client": "gl-node/22.21.1",
          },
          body: JSON.stringify({
            tier_id: tier,
            metadata: {
              ide_type: "ANTIGRAVITY",
              ide_version: clientVersion("antigravity"),
              ide_name: "antigravity",
            },
          }),
        },
        30_000,
      );
      if (!onboard.ok) {
        return onboard;
      }
      if (onboard.value.done === true) {
        onboardedTier = tier;
        projectId = project(object(onboard.value.response));
        if (!projectId) {
          const reloaded = await json(context, `${daily}loadCodeAssist`, loadRequest);
          if (!reloaded.ok) {
            return reloaded;
          }
          lastLoad = reloaded.value;
          projectId = project(reloaded.value);
          if (!projectId) {
            return fail(
              "provider-error",
              "Antigravity account provisioning did not provide a project. Sign in to the official Antigravity app with the same Google account, finish onboarding, then start a fresh login.",
            );
          }
        }
        break;
      }
      if (attempt < 4) {
        try {
          await delay(2000, undefined, { signal: context.signal });
        } catch {
          return fail("cancelled", "Operation cancelled.");
        }
      }
    }
  }
  if (!projectId) {
    return fail(
      "provider-error",
      "Antigravity onboarding did not finish after five attempts. Try signing in again.",
      true,
    );
  }
  return ok({
    project: projectId,
    email: user.value.email!,
    accountId: text(user.value.id),
    plan: text(currentTier.id) ?? onboardedTier,
    credits: googleOneAICreditsAvailable(lastLoad),
  });
}

async function tokens(
  context: ProviderContext,
  parameters: Record<string, string>,
): Promise<Result<ObjectValue>> {
  const response = await json(context, tokenURL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...parameters }),
  });
  if (!response.ok) {
    return response;
  }
  if (
    !text(response.value.access_token) ||
    typeof response.value.expires_in !== "number" ||
    !Number.isFinite(response.value.expires_in) ||
    response.value.expires_in <= 0
  ) {
    return fail("provider-error", "Google returned invalid token credentials.");
  }
  return ok({
    accessToken: response.value.access_token!,
    refreshToken: text(response.value.refresh_token),
    expiresAt: new Date(Date.now() + response.value.expires_in * 1000).toISOString(),
  });
}

async function modelData(
  state: CredentialState,
  context: ProviderContext,
): Promise<Result<ObjectValue>> {
  const token = text(state.credentials.accessToken);
  if (!token) {
    return fail("auth-required", "Sign in to Antigravity first.");
  }
  return json(context, `${daily}fetchAvailableModels`, {
    method: "POST",
    headers: headers(token),
    body: "{}",
  });
}

// Follow the management-center buildAntigravityQuotaGroups contract: one window
// per reported bucket, preserving group identity rather than expanding model IDs.
function summaryWindows(payload: Record<string, unknown>): QuotaWindow[] {
  const label = (value: unknown): string | null =>
    typeof value === "string"
      ? value.trim() || null
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : null;
  const groups = Array.isArray(payload.groups) ? payload.groups : [];
  return groups.flatMap((value, groupIndex) => {
    const group = record(value);
    const name = label(group.displayName ?? group.display_name) ?? `Quota Group ${groupIndex + 1}`;
    const id =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || `quota-group-${groupIndex + 1}`;
    const description = label(group.description);
    return (Array.isArray(group.buckets) ? group.buckets : [])
      .flatMap((value, bucketIndex) => {
        const bucket = record(value);
        const raw = bucket.remainingFraction ?? bucket.remaining_fraction;
        const fraction =
          number(raw) ??
          (typeof raw === "string" && raw.trim().endsWith("%")
            ? number(raw.trim().slice(0, -1)) === null
              ? null
              : Number(raw.trim().slice(0, -1)) / 100
            : null);
        if (fraction === null) return [];
        const period = label(bucket.window);
        const bucketId =
          label(bucket.bucketId ?? bucket.bucket_id) ??
          `${id}-${period ?? "bucket"}-${bucketIndex + 1}`;
        const bucketDescription = label(bucket.description);
        const bucketName =
          label(bucket.displayName ?? bucket.display_name) ??
          bucketDescription ??
          period ??
          bucketId;
        const normalizedPeriod = period?.toLowerCase();
        const durationSeconds = ["5h", "five-hour", "five_hour"].includes(normalizedPeriod ?? "")
          ? 18000
          : ["weekly", "week"].includes(normalizedPeriod ?? "")
            ? 604800
            : null;
        return [
          window(`${name}: ${bucketName}`, {
            id: bucketId,
            group: { id, name, ...(description ? { description } : {}) },
            ...(bucketDescription ? { description: bucketDescription } : {}),
            durationSeconds,
            remainingPercent: percent(fraction * 100),
            resetsAt: resetTimestamp(bucket.resetTime ?? bucket.reset_time),
          }),
        ];
      })
      .sort((a, b) => {
        const order = (value: QuotaWindow): number =>
          value.durationSeconds === 18000 ? 0 : value.durationSeconds === 604800 ? 1 : 2;
        return order(a) - order(b) || a.name.localeCompare(b.name);
      });
  });
}

export const antigravity: ProviderAdapter = {
  descriptor: {
    id: "antigravity",
    name: "Antigravity",
    authMethods: ["callback"],
    endpoints: [
      "models",
      "chat.completions",
      "responses",
      "count_tokens",
      "generateContent",
      "interactions",
      "responses.compact",
    ],
    quota: true,
    modelDiscovery: "live",
  },
  async beginAuth(context, options) {
    if (options?.method === "device") {
      return fail("unsupported", "Antigravity uses callback authentication.");
    }
    const redirectURI = "http://localhost:51121/oauth-callback";
    const { state, verifier, challenge } = createPKCE();
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectURI,
      response_type: "code",
      access_type: "offline",
      prompt: "consent",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: [
        "cloud-platform",
        "userinfo.email",
        "userinfo.profile",
        "aicode",
        "cclog",
        "experimentsandconfigs",
      ]
        .map((scope) => `https://www.googleapis.com/auth/${scope}`)
        .join(" "),
    }).toString();
    return ok(
      createOAuthSession({
        url: url.toString(),
        redirectURI,
        state,
        signal: context.signal,
        exchange: async (code, signal) => {
          const loginContext = { ...context, signal };
          const token = await tokens(loginContext, {
            code,
            redirect_uri: redirectURI,
            grant_type: "authorization_code",
            code_verifier: verifier,
          });
          if (!token.ok) {
            return token;
          }
          if (!text(token.value.refreshToken)) {
            return fail(
              "provider-error",
              "Google did not return a refresh token; authorize offline access again.",
            );
          }
          const account = await discover(String(token.value.accessToken), loginContext);
          if (!account.ok) {
            return account;
          }
          return ok({
            provider: "antigravity" as const,
            authenticatedAt: new Date().toISOString(),
            credentials: { ...token.value, ...account.value },
          });
        },
      }),
    );
  },
  async connect() {
    return fail("unsupported", "Antigravity requires browser authentication.");
  },
  async checkAuth(state, context, options) {
    const { accessToken, refreshToken, expiresAt } = state.credentials;
    if (
      state.provider !== "antigravity" ||
      !text(state.credentials.project) ||
      !text(accessToken) ||
      !text(expiresAt) ||
      !Number.isFinite(Date.parse(String(expiresAt)))
    ) {
      return fail("auth-required", "Antigravity state is missing valid credentials.");
    }
    if (!options?.forceRefresh && Date.parse(String(expiresAt)) > Date.now() + 60_000) {
      return ok(state);
    }
    if (!text(refreshToken)) {
      return fail("auth-required", "Antigravity login has expired.");
    }
    const updated = await tokens(context, {
      grant_type: "refresh_token",
      refresh_token: String(refreshToken),
    });
    if (!updated.ok) {
      return updated;
    }
    return ok({
      ...state,
      credentials: {
        ...state.credentials,
        ...updated.value,
        refreshToken: updated.value.refreshToken ?? refreshToken!,
      },
    });
  },
  async getAccount(state) {
    const plan = text(state.credentials.plan);
    return ok({
      id: text(state.credentials.accountId),
      email: text(state.credentials.email),
      plan,
      isFree: plan === "free-tier" ? true : null,
      lastAuthenticatedAt: state.authenticatedAt,
    });
  },
  async getQuota(state, context) {
    const token = text(state.credentials.accessToken),
      projectId = text(state.credentials.project);
    if (!token || !projectId) return fail("auth-required", "Sign in to Antigravity first.");
    let last: Awaited<ReturnType<typeof quotaJSON>> | undefined;
    let hadSuccess = false;
    let priorityError: Extract<Awaited<ReturnType<typeof quotaJSON>>, { ok: false }> | undefined;
    // Consumer fallback chain is daily -> prod only: the sandbox host is selected by
    // the real client only for Google-internal builds, so a consumer token probing
    // daily-cloudcode-pa.sandbox.googleapis.com is trivially anomalous.
    for (const endpoint of [daily, prod]) {
      const result = await quotaJSON(context, `${endpoint}retrieveUserQuotaSummary`, {
        method: "POST",
        headers: { ...headers(token), "user-agent": antigravityQuotaUserAgent() },
        body: JSON.stringify({ project: projectId }),
      });
      last = result;
      if (context.signal.aborted) return fail("cancelled", "Quota request cancelled.");
      if (!result.ok) {
        if (result.error.status === 429 || result.error.retryAfterSeconds !== undefined)
          return result;
        if (result.error.status === 403 || result.error.status === 404) priorityError ??= result;
        continue;
      }
      hadSuccess = true;
      const windows = summaryWindows(result.value);
      // A successful empty endpoint does not preclude usable data on the next host.
      if (windows.length) return quota(windows);
    }
    // Model discovery describes availability, not independent account quota buckets.
    if (hadSuccess) return quota([]);
    if (priorityError) return priorityError;
    return last && !last.ok
      ? last
      : fail("provider-error", "Antigravity returned no quota groups.");
  },
  async listModels(state, context) {
    const data = await modelData(state, context);
    if (!data.ok) {
      return data;
    }
    if (
      !data.value.models ||
      typeof data.value.models !== "object" ||
      Array.isArray(data.value.models)
    ) {
      return fail("provider-error", "Antigravity did not return a model map.");
    }
    return ok(
      Object.keys(data.value.models).map((id) => ({
        id,
        object: "model" as const,
        created: 0,
        owned_by: "antigravity",
      })),
    );
  },
  async execute(request, state, context) {
    const token = text(state.credentials.accessToken),
      projectId = text(state.credentials.project);
    if (!token || !projectId) {
      return Response.json(
        { error: { message: "Antigravity login is required.", type: "authentication_error" } },
        { status: 401 },
      );
    }
    if (interactionsPaths.has(new URL(request.url).pathname)) {
      if (request.method !== "POST") return protocolError("Unsupported Interactions method", 405);
      const original = await requestBody(request);
      if (original instanceof Response) return original;
      if (
        typeof original.model !== "string" ||
        !original.model.trim() ||
        !(typeof original.input === "string" || Array.isArray(original.input))
      )
        return protocolError("Antigravity Interactions requires model and input.");
      if (original.stream !== undefined && typeof original.stream !== "boolean")
        return protocolError("Interactions stream must be a boolean.");
      for (const key of ["store", "background"])
        if (original[key] !== undefined && typeof original[key] !== "boolean")
          return protocolError(`Interactions ${key} must be a boolean.`);
      if (original.previous_interaction_id)
        return protocolError(
          "Antigravity Interactions requires full input history; ID-only continuation is unavailable.",
        );
      if (original.store === true || original.background === true || original.agent !== undefined)
        return protocolError(
          "Antigravity Interactions does not provide stored/background agent jobs.",
        );
      if (!context.prepareAntigravityInteractions || !context.translateAntigravityInteractions)
        return protocolError("Native Interactions translation is unavailable.", 503);
      const signal = AbortSignal.any([request.signal, context.signal]);
      const prepared = await context.prepareAntigravityInteractions(original, signal);
      prepared.body.project = projectId;
      if (hasGoogleOneAICredits(state.credentials))
        prepared.body.enabledCreditTypes = ["GOOGLE_ONE_AI"];
      let response = await context.fetch(
        `${daily}${prepared.upstreamStream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
        { method: "POST", headers: headers(token), body: JSON.stringify(prepared.body), signal },
      );
      if (response.ok && !original.stream && prepared.upstreamStream)
        response = await collectGeminiStream(response, signal);
      return context.translateAntigravityInteractions(original, prepared.body, response, signal);
    }
    const sendPrepared = async (
      body: Record<string, any>,
      signal: AbortSignal,
      action?: "count",
      chat = false,
    ): Promise<Response> => {
      const combined = AbortSignal.any([signal, context.signal]);
      const prepared = await context.prepareAntigravity!(body, action === "count", combined, chat);
      if (action !== "count") {
        prepared.body.project = projectId;
        if (chat && body.stop !== undefined)
          prepared.body.request.generationConfig = {
            ...prepared.body.request.generationConfig,
            stopSequences: Array.isArray(body.stop) ? body.stop : [body.stop],
          };
        // The adapter requires affirmative credit evidence from account discovery.
        if (hasGoogleOneAICredits(state.credentials) && !("enabledCreditTypes" in prepared.body))
          prepared.body.enabledCreditTypes = ["GOOGLE_ONE_AI"];
      }
      const response = await context.fetch(
        `${daily}${action === "count" ? "countTokens" : prepared.upstreamStream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
        {
          method: "POST",
          headers: headers(token),
          body: JSON.stringify(prepared.body),
          signal: combined,
        },
      );
      return response.ok && !body.stream && prepared.upstreamStream
        ? collectGeminiStream(
            response,
            combined,
            Number(object(prepared.body.request?.generationConfig).candidateCount ?? 1),
          )
        : response;
    };
    return executeGemini(
      request,
      async (body, signal, action) => {
        if (context.prepareAntigravity) return sendPrepared(body, signal, action);
        const { model, stream, ...native } = body;
        try {
          prepareAntigravityRequest(
            native,
            String(model),
            action === "count",
            !context.cleanAntigravity,
          );
          if (context.cleanAntigravity && action !== "count") {
            const cleaned = await context.cleanAntigravity(
              native,
              String(model),
              AbortSignal.any([signal, context.signal]),
            );
            Object.assign(native, cleaned);
          }
        } catch (error) {
          return protocolError(
            error instanceof Error ? error.message : "Invalid Antigravity request",
          );
        }
        if (action !== "count") {
          // The native wrapper owns these fields; SDK metadata must not replace them.
          delete native.safetySettings;
          if (String(model).includes("claude")) {
            native.toolConfig = {
              ...object(native.toolConfig),
              functionCallingConfig: {
                ...object(object(native.toolConfig).functionCallingConfig),
                mode: "VALIDATED",
              },
            };
          } else if (native.generationConfig) {
            const config = object(native.generationConfig);
            delete config.maxOutputTokens;
          }
          if (!String(model).includes("image") && !native.sessionId) {
            native.sessionId = stableSessionID(native, antigravityAuthID(state.credentials));
          }
        } else {
          delete native.sessionId;
          delete native.safetySettings;
          delete native.toolConfig;
          delete native.labels;
        }
        const collect =
          action !== "count" &&
          !stream &&
          /claude|gemini-3-pro|gemini-3\.1-flash-image/.test(String(model));
        const response = await context.fetch(
          `${daily}${action === "count" ? "countTokens" : stream || collect ? "streamGenerateContent?alt=sse" : "generateContent"}`,
          {
            method: "POST",
            headers: headers(token),
            signal: AbortSignal.any([signal, context.signal]),
            body: JSON.stringify(
              action === "count"
                ? { request: { ...native, model: countTokensModel(String(model)) } }
                : buildFallbackEnvelope(
                    projectId,
                    String(model),
                    native,
                    hasGoogleOneAICredits(state.credentials),
                  ),
            ),
          },
        );
        return collect && response.ok
          ? collectGeminiStream(
              response,
              signal,
              Number(object(native.generationConfig).candidateCount ?? 1),
            )
          : response;
      },
      true,
      context.prepareAntigravity
        ? (body, signal, action) => sendPrepared(body, signal, action, true)
        : undefined,
      true,
    );
  },
};

export const createProvider = (): ProviderAdapter => antigravity;
