import { createHash, randomUUID } from "node:crypto";
import { compression } from "../../http.js";
import type { CredentialState } from "../contract.js";

const legacyModels = new Set([
  "claude-3-5-haiku-20241022",
  "claude-3-5-haiku-latest",
  "claude-3-7-sonnet-20250219",
  "claude-3-7-sonnet-latest",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
  "claude-opus-4",
  "claude-opus-4-20250514",
  "claude-opus-4-1",
  "claude-opus-4-1-20250805",
  "claude-opus-4-5",
  "claude-opus-4-5-20251101",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-sonnet-4",
  "claude-sonnet-4-20250514",
  "claude-sonnet-4-5",
  "claude-sonnet-4-5-20250929",
  "claude-sonnet-4-6",
]);

/** Application-level baseline verified against CLIProxyAPI 20c9095; native TLS is a separate concern. */
export function oauthHeaders(
  body: Record<string, any>,
  state: CredentialState,
  incoming: Headers,
  count: boolean,
): Headers {
  const h = new Headers({
    Authorization: `Bearer ${state.credentials.accessToken}`,
    "Content-Type": "application/json",
    "Anthropic-Version": "2023-06-01",
    "Anthropic-Dangerous-Direct-Browser-Access": "true",
    "User-Agent": "claude-cli/2.1.280 (external, cli)",
    "X-App": "cli",
    "X-Stainless-Package-Version": "0.112.1",
    "X-Stainless-Runtime-Version": "v26.3.0",
    "X-Stainless-Runtime": "node",
    "X-Stainless-Lang": "js",
    "X-Stainless-Os": "MacOS",
    "X-Stainless-Arch": "arm64",
    "X-Stainless-Retry-Count": "0",
    "X-Client-Request-Id": randomUUID(),
    Accept: "application/json",
    "Accept-Encoding": compression,
    Connection: "keep-alive",
  });
  if (!count) h.set("X-Stainless-Timeout", "600");
  const model = String(body.model).split("/").at(-1)!;
  const betas = ["claude-code-20250219", "oauth-2025-04-20", "interleaved-thinking-2025-05-14"];
  if (!body.thinking?.display) betas.push("redact-thinking-2026-02-12");
  betas.push(
    "thinking-token-count-2026-05-13",
    "context-management-2025-06-27",
    "prompt-caching-scope-2026-01-05",
  );
  const legacy = legacyModels.has(model.toLowerCase());
  const perTurn = /^claude-(?:opus-5-5|fable-5-1)(?:$|[-\[])/.test(model);
  if (!legacy) {
    betas.push("mid-conversation-system-2026-04-07");
    if (perTurn) betas.push("per-turn-control-2026-07-01");
    if (body.output_config?.timing) betas.push("timing-2026-09-09");
    if (!/^claude-sonnet-5(?:$|-)(?!5)/.test(model))
      betas.push("mid-conversation-tool-changes-2026-07-01");
  }
  if (body.output_config?.effort) betas.push("effort-2025-11-24");
  if (body.output_config?.format) betas.push("structured-outputs-2025-12-15");
  if (body.thinking?.block_binding || (perTurn && body.thinking?.type === "adaptive"))
    betas.push("thinking-binding-controls-2026-08-01");
  if (body.thinking?.display === "updates") betas.push("thinking-display-updates-2026-08-18");
  if (body.speed === "fast") betas.push("fast-mode-2026-02-01");
  if (body.safeguards) betas.push("dangerous-tool-use-2026-09-03");
  if (count)
    betas.splice(
      0,
      betas.length,
      "claude-code-20250219",
      "oauth-2025-04-20",
      "interleaved-thinking-2025-05-14",
      "context-management-2025-06-27",
      "token-counting-2024-11-01",
    );
  else betas.push("extended-cache-ttl-2025-04-11");
  for (const beta of (incoming.get("anthropic-beta") ?? "").split(","))
    if (beta.trim()) betas.push(beta.trim());
  h.set("Anthropic-Beta", [...new Set(betas)].join(","));

  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(body.metadata?.user_id ?? "{}");
  } catch {
    /* An SDK user label is not an OAuth credential identity. */
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) metadata = {};
  const seed = String(
    state.credentials.accountId ?? state.credentials.refreshToken ?? state.credentials.accessToken,
  );
  const digest = createHash("sha256")
    .update(seed)
    .update(JSON.stringify(body.messages?.[0] ?? {}))
    .digest("hex");
  const session =
    typeof metadata.session_id === "string" && metadata.session_id
      ? metadata.session_id
      : `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  h.set("X-Claude-Code-Session-Id", session);
  if (state.credentials.accountId) {
    body.metadata = {
      ...body.metadata,
      user_id: JSON.stringify({
        ...metadata,
        device_id:
          state.credentials.clientDeviceId ?? createHash("sha256").update(seed).digest("hex"),
        account_uuid: state.credentials.accountId,
        session_id: session,
      }),
    };
  }
  return h;
}
