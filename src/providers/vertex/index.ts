import { createPrivateKey, sign } from "node:crypto";
import { ok, fail } from "../../result.js";
import type { ProviderAdapter } from "../contract.js";
import { executeGemini, executeInteractions } from "../../protocols/gemini.js";
import { protocolError, translatedHeaders } from "../../protocols/openai.js";
import { encodeSSE } from "../../protocols/sse.js";
import { discardResponse, rateLimitFailure } from "../../http.js";
import { estimateTokens } from "../../protocols/tokens.js";

const tokenURI = "https://oauth2.googleapis.com/token";
const locations = /^[a-z]+(?:-[a-z]+)+\d$/;
const projects = /^(?:[a-z][a-z0-9-]{4,62}[a-z0-9]|[0-9]+)$/;
export const vertex: ProviderAdapter = {
  descriptor: {
    id: "vertex",
    name: "Vertex AI",
    authMethods: ["api-key", "service-account"],
    endpoints: [
      "models",
      "chat.completions",
      "responses",
      "count_tokens",
      "generateContent",
      "interactions",
    ],
    quota: false,
    modelDiscovery: "catalog",
  },
  async beginAuth() {
    return fail("unsupported", "Vertex requires an API key or service account.");
  },
  async connect(input) {
    try {
      const location = input.kind === "relay" ? "global" : (input.location ?? "global");
      const interactions = input.kind === "relay" ? false : input.interactions;
      if (interactions !== undefined && typeof interactions !== "boolean")
        return fail("invalid-state", "Vertex interactions must be a boolean.");
      if (location !== "global" && !locations.test(location)) {
        return fail("invalid-state", "Invalid Vertex location.");
      }
      if (input.kind === "api-key") {
        if (
          input.project !== undefined &&
          (typeof input.project !== "string" || !projects.test(input.project))
        )
          return fail("invalid-state", "Invalid Google project ID.");
        if (
          typeof input.apiKey !== "string" ||
          !input.apiKey.trim() ||
          input.baseURL ||
          input.headers
        ) {
          return fail(
            "invalid-state",
            "Provide a Vertex API key without endpoint or header overrides.",
          );
        }
        return ok({
          provider: "vertex",
          authenticatedAt: new Date().toISOString(),
          credentials: {
            apiKey: input.apiKey,
            location,
            ...(input.project ? { project: input.project } : {}),
            ...(interactions !== undefined ? { interactions } : {}),
          },
        });
      }
      if (input.kind !== "service-account") {
        return fail("invalid-state", "Vertex requires a service account or API key.");
      }
      const account =
        typeof input.serviceAccount === "string"
          ? JSON.parse(input.serviceAccount)
          : input.serviceAccount;
      if (
        !account ||
        account.type !== "service_account" ||
        typeof account.client_email !== "string" ||
        !/^[^@\s]+@[^@\s]+$/.test(account.client_email) ||
        typeof account.private_key !== "string" ||
        (account.token_uri !== undefined && account.token_uri !== tokenURI)
      ) {
        return fail("invalid-state", "Invalid Google service account.");
      }
      const key = createPrivateKey(account.private_key);
      if (key.asymmetricKeyType !== "rsa") {
        return fail("invalid-state", "Service account requires an RSA key.");
      }
      const project = input.project ?? account.project_id;
      if (typeof project !== "string" || !projects.test(project)) {
        return fail("invalid-state", "Invalid Google project ID.");
      }
      return ok({
        provider: "vertex",
        authenticatedAt: new Date().toISOString(),
        credentials: {
          clientEmail: account.client_email,
          privateKey: account.private_key,
          project,
          location,
          ...(interactions !== undefined ? { interactions } : {}),
        },
      });
    } catch {
      return fail("invalid-state", "Invalid Google service account JSON or private key.");
    }
  },
  async checkAuth(state, context, options) {
    const c = state.credentials;
    if (c.interactions !== undefined && typeof c.interactions !== "boolean")
      return fail("invalid-state", "Invalid Vertex Interactions configuration.");
    if (c.project !== undefined && (typeof c.project !== "string" || !projects.test(c.project)))
      return fail("invalid-state", "Invalid Google project ID.");
    if (
      typeof c.location !== "string" ||
      (c.location !== "global" && !locations.test(c.location))
    ) {
      return fail("invalid-state", "Invalid Vertex location.");
    }
    if (typeof c.apiKey === "string" && c.apiKey) {
      return ok(state);
    }
    if (
      typeof c.clientEmail !== "string" ||
      typeof c.privateKey !== "string" ||
      typeof c.project !== "string"
    ) {
      return fail("auth-required", "Vertex service account credentials are missing.");
    }
    try {
      if (
        createPrivateKey(c.privateKey).asymmetricKeyType !== "rsa" ||
        !projects.test(c.project) ||
        !/^[^@\s]+@[^@\s]+$/.test(c.clientEmail)
      ) {
        return fail("invalid-state", "Invalid Google service account.");
      }
    } catch {
      return fail("invalid-state", "Invalid Google service account private key.");
    }
    if (
      !options?.forceRefresh &&
      typeof c.accessToken === "string" &&
      typeof c.expiresAt === "number" &&
      c.expiresAt > Date.now() + 60_000
    ) {
      return ok(state);
    }
    try {
      const now = Math.floor(Date.now() / 1000);
      const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
      const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: c.clientEmail, scope: "https://www.googleapis.com/auth/cloud-platform", aud: tokenURI, iat: now, exp: now + 3600 })}`;
      const assertion = `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), c.privateKey).toString("base64url")}`;
      const response = await context.fetch(tokenURI, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }),
        signal: context.signal,
      });
      if (!response.ok) {
        if (response.status === 429)
          return rateLimitFailure(response, "Google token exchange was rate limited.");
        let invalidGrant = false;
        if (response.status === 400) {
          try {
            invalidGrant =
              ((await response.json()) as { error?: unknown }).error === "invalid_grant";
          } catch {
            /* Use status classification. */
          }
        }
        await discardResponse(response);
        return fail(
          response.status === 401 || response.status === 403 || invalidGrant
            ? "auth-required"
            : "provider-error",
          `Google token exchange failed (${response.status}).`,
          response.status >= 500,
        );
      }
      const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
      if (
        typeof body.access_token !== "string" ||
        !body.access_token ||
        typeof body.expires_in !== "number" ||
        !Number.isFinite(body.expires_in) ||
        body.expires_in <= 0
      ) {
        return fail("provider-error", "Google returned invalid token credentials.");
      }
      return ok({
        ...state,
        credentials: {
          ...c,
          accessToken: body.access_token,
          expiresAt: Date.now() + body.expires_in * 1000,
        },
      });
    } catch {
      return fail(
        context.signal.aborted ? "cancelled" : "network-error",
        "Google token exchange could not complete.",
        true,
      );
    }
  },
  async getAccount(state) {
    return ok({
      id: typeof state.credentials.project === "string" ? state.credentials.project : null,
      email:
        typeof state.credentials.clientEmail === "string" ? state.credentials.clientEmail : null,
      plan: null,
      isFree: null,
      lastAuthenticatedAt: state.authenticatedAt,
    });
  },
  async getQuota() {
    return ok({ supported: false, checkedAt: new Date().toISOString(), windows: [] });
  },
  // CLIProxyAPI e2bff01 internal/registry/models/models.json vertex catalog; project access is not guaranteed.
  async listModels() {
    return ok(
      [
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-2.5-flash-image",
        "gemini-2.5-flash-lite",
        "gemini-3-pro",
        "gemini-3-flash",
        "gemini-3.1-pro",
        "gemini-3.1-pro-preview",
        "gemini-3.1-flash-image",
        "gemini-3.1-flash-lite",
        "gemini-3-pro-image",
        "imagen-4.0-generate-001",
        "imagen-4.0-ultra-generate-001",
        "imagen-3.0-generate-002",
        "imagen-3.0-fast-generate-001",
        "imagen-4.0-fast-generate-001",
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.6-flash",
        "gemini-4-argon",
        "gemini-3.8-flash",
      ].map((id) => ({ id, object: "model" as const, created: 0, owned_by: "google" })),
    );
  },
  async execute(request, state, context) {
    const c = state.credentials;
    const path = new URL(request.url).pathname;
    if (
      request.method === "POST" &&
      [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/chat/completions/count_tokens",
        "/v1/messages/count_tokens",
      ].includes(path)
    ) {
      let body: Record<string, any>;
      try {
        body = await request.clone().json();
      } catch {
        return protocolError("Invalid request JSON");
      }
      const model = String(body?.model ?? "")
        .trim()
        .replace(/\([^()]*\)$/, "");
      const partner =
        /^publishers\/([^/]+)\/models\/([^/]+)$/i.exec(model) ?? /^([^/]+)\/([^/]+)$/.exec(model);
      if (partner && !["google", "models", "publishers"].includes(partner[1]!.toLowerCase())) {
        if (path.endsWith("/count_tokens")) return estimateTokens(request);
        if (typeof c.apiKey === "string")
          return protocolError(
            "Vertex endpoints/openapi on aiplatform.googleapis.com requires service account credentials",
          );
        if (!context.responsesHTTP)
          return protocolError("Vertex OpenAPI requires the native transport", 503);
        return context.responsesHTTP(request, state);
      }
    }
    const location = typeof c.location === "string" ? c.location : "global";
    const host =
      location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
    const baseURL =
      typeof c.apiKey === "string"
        ? "https://aiplatform.googleapis.com/v1/publishers/google"
        : `https://${host}/v1/projects/${encodeURIComponent(String(c.project))}/locations/${encodeURIComponent(location)}/publishers/google`;
    const headers: Record<string, string> =
      typeof c.apiKey === "string"
        ? { "x-goog-api-key": c.apiKey }
        : { Authorization: `Bearer ${String(c.accessToken)}` };
    if (
      ["/v1/interactions", "/v1beta/interactions", "/v1beta1/interactions"].includes(
        new URL(request.url).pathname,
      )
    ) {
      if (c.interactions !== true)
        return protocolError(
          "Enable interactions when connecting Vertex to use native Interactions.",
          400,
        );
      return executeInteractions(request, async (body, signal) => {
        if (context.prepareBody)
          body = await context.prepareBody("vertex", body, "/v1beta1/interactions", false, signal);
        const project =
          typeof c.project === "string"
            ? `/projects/${encodeURIComponent(c.project)}/locations/global`
            : "";
        return context.fetch(
          `https://aiplatform.googleapis.com/v1beta1${project}/interactions${body.stream === true ? "?alt=sse" : ""}`,
          {
            method: "POST",
            headers: {
              ...headers,
              "Content-Type": "application/json",
              "Api-Revision": request.headers.get("api-revision") || "2026-05-20",
            },
            body: JSON.stringify(body),
            signal: AbortSignal.any([signal, context.signal]),
          },
        );
      });
    }
    const send = async (
      body: Record<string, any>,
      signal: AbortSignal,
      action?: "count",
      chat = false,
    ): Promise<Response> => {
      const requestedStream = body.stream === true;
      const requestedModel = String(body.model);
      // Imagen is listed in the upstream Vertex catalog but uses predict, not
      // GenerateContent. Adapt predictions back to Gemini before translation.
      if (requestedModel.startsWith("imagen-") && action !== "count") {
        const contentPrompt = body.contents?.[0]?.parts?.[0]?.text;
        const messagePrompt = Array.isArray(body.messages)
          ? body.messages.find(
              (message: any) => typeof message?.content === "string" && message.content,
            )?.content
          : undefined;
        // Match the executor's native Imagen fallback order as well as the
        // translated Chat contents envelope.
        const prompt = [contentPrompt, messagePrompt, body.prompt].find(
          (value) => typeof value === "string" && value,
        );
        if (!prompt) return protocolError("Imagen requires a text prompt");
        const config = body.generationConfig as Record<string, any> | undefined;
        const instance: Record<string, unknown> = { prompt };
        if (body.negativePrompt !== undefined) instance.negativePrompt = body.negativePrompt;
        const parameters: Record<string, unknown> = {
          sampleCount: body.sampleCount ?? config?.candidateCount ?? 1,
        };
        const aspectRatio = body.aspectRatio ?? config?.imageConfig?.aspectRatio;
        if (aspectRatio !== undefined) parameters.aspectRatio = aspectRatio;
        const response = await context.fetch(
          `${baseURL}/models/${encodeURIComponent(requestedModel)}:predict`,
          {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ instances: [instance], parameters }),
            signal,
          },
        );
        if (!response.ok) return response;
        const value = (await response.json()) as Record<string, any>;
        if (!Array.isArray(value.predictions))
          return protocolError("Invalid Imagen predictions", 502);
        const parts = value.predictions
          .filter((p: any) => typeof p?.bytesBase64Encoded === "string" && p.bytesBase64Encoded)
          .map((p: any) => ({
            inlineData: { mimeType: p.mimeType || "image/png", data: p.bytesBase64Encoded },
          }));
        if (!parts.length) return protocolError("Imagen returned no image", 502);
        const result = {
          candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
          modelVersion: requestedModel,
          usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
        };
        const responseHeaders = translatedHeaders(response);
        if (requestedStream) {
          responseHeaders.set("content-type", "text/event-stream");
          return new Response(Buffer.from(encodeSSE(undefined, result)), {
            headers: responseHeaders,
          });
        }
        return Response.json(result, { headers: responseHeaders });
      }
      // Normalize with the API-key executor in capture-only mode; the actual
      // request still uses the selected service account or API key below.
      if (context.prepareBody)
        body = await context.prepareBody(
          "vertex",
          body,
          chat ? "chat" : "",
          action === "count",
          signal,
        );
      const { model, stream: streamValue, ...payload } = body;
      const stream = requestedStream;
      if (action === "count") {
        for (const key of ["tools", "generationConfig", "safetySettings"]) delete payload[key];
      }
      return context.fetch(
        `${baseURL}/models/${encodeURIComponent(String(model))}:${action === "count" ? "countTokens" : stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ ...payload, model }),
          signal,
        },
      );
    };
    return executeGemini(
      request,
      send,
      false,
      context.prepareBody
        ? (body, signal, action) =>
            String(body.model).startsWith("imagen-")
              ? send(body, signal, action)
              : send(body, signal, action, true)
        : undefined,
    );
  },
};

export const createVertexProvider = () => vertex;
