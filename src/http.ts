import type { Result } from "./types.js";

// The packaged Go transport decodes every compression format used by CLIProxyAPI.
export const compression = "gzip, deflate, br, zstd";

export function retryAfterMilliseconds(headers: Headers): number | undefined {
  const milliseconds = headers.get("retry-after-ms")?.trim() ?? "";
  const retryAfter = headers.get("retry-after")?.trim() ?? "";
  const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
  if (decimal.test(milliseconds))
    return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Number(milliseconds)));
  if (decimal.test(retryAfter))
    return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Number(retryAfter) * 1000));
  const date = /^[A-Z]{3}/i.test(retryAfter) ? Date.parse(retryAfter) : NaN;
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export function retryAfterSeconds(headers: Headers): number | undefined {
  const milliseconds = retryAfterMilliseconds(headers);
  return milliseconds === undefined ? undefined : Math.ceil(milliseconds / 1000);
}

export function rateLimitFailure(response: Response, message: string): Result<never> {
  void discardResponse(response);
  const retryAfter = retryAfterSeconds(response.headers);
  return {
    ok: false,
    error: {
      code: "rate-limited",
      message,
      retryable: true,
      status: 429,
      ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
    },
  };
}

/** Recognize responses that ask the caller to slow down. */
export function hasBackpressure(response: Response): boolean {
  return (
    !response.ok &&
    (response.status === 429 ||
      response.headers.has("retry-after") ||
      response.headers.has("retry-after-ms"))
  );
}

/** Match the OpenAI SDK's retryable HTTP status policy. */
export function shouldRetryHTTP(response: Response): boolean {
  const hint = response.headers.get("x-should-retry");
  if (hint === "true" || hint === "false") return hint === "true";
  return [408, 409, 429].includes(response.status) || response.status >= 500;
}

/** Release a response that a control-plane operation will not return or read. */
export async function discardResponse(response: Response): Promise<void> {
  if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
}
