import { fail, ok } from "../result.js";
import { discardResponse, retryAfterSeconds } from "../http.js";
import { ownResponse } from "../transport.js";
import type { Quota, QuotaWindow, Result } from "../types.js";
import type { ProviderContext } from "./contract.js";

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const number = (value: unknown): number | null => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
export const percent = (value: number | null): number | null =>
  value === null ? null : Math.max(0, Math.min(100, value));
export const timestamp = (value: unknown): string | null => {
  const ms =
    typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value * 1000 : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
};
/** Quota reset instants: ISO timestamps or Unix seconds/milliseconds, as in
 * management-center's resetInstants.ts. Parse numeric strings before Date so
 * zero/negative epochs cannot become unrelated calendar dates (e.g. "0" -> 2000).
 * Existing timestamp() callers retain their original seconds-only contract.
 */
export const resetTimestamp = (value: unknown): string | null => {
  const numeric = number(value);
  const ms =
    numeric !== null
      ? numeric > 0
        ? numeric < 1e11
          ? numeric * 1000
          : numeric
        : NaN
      : typeof value === "string" && value.trim()
        ? Date.parse(value.trim().replace(/(\.\d{6})\d+/, "$1"))
        : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
};
export const window = (name: string, fields: Partial<QuotaWindow> = {}): QuotaWindow => ({
  name,
  model: null,
  durationSeconds: null,
  remainingPercent: null,
  remaining: null,
  limit: null,
  unit: null,
  resetsAt: null,
  ...fields,
});
export const quota = (
  windows: QuotaWindow[],
  supported = true,
  details: Pick<Quota, "balances" | "usageBreakdown" | "warnings"> = {},
): Result<Quota> => ok({ supported, checkedAt: new Date().toISOString(), windows, ...details });

/** Do not include upstream bodies in errors: billing endpoints may return credentials. */
export async function quotaJSON(
  context: ProviderContext,
  url: string,
  init: RequestInit,
): Promise<Result<Record<string, unknown>>> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]);
  let response: Response | undefined;
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => {
    rejectAbort(signal.reason);
    if (response) void discardResponse(response);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    const work = (async (): Promise<Result<Record<string, unknown>>> => {
      signal.throwIfAborted();
      const fetched = await context.fetch(url, {
        ...init,
        signal,
        redirect: "error",
      });
      if (signal.aborted) {
        void discardResponse(fetched);
        throw signal.reason;
      }
      response = ownResponse(fetched, () => {}, signal);
      if (!response.ok) {
        void discardResponse(response);
        const error = fail(
          response.status === 401 || response.status === 403
            ? "auth-required"
            : response.status === 429
              ? "rate-limited"
              : "provider-error",
          `Quota request failed (${response.status}).`,
          response.status === 429 || response.status >= 500,
        );
        if (!error.ok) {
          error.error.status = response.status;
          const retryAfter = retryAfterSeconds(response.headers);
          if (retryAfter !== undefined) error.error.retryAfterSeconds = retryAfter;
        }
        return error;
      }
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        signal.throwIfAborted();
        return fail("provider-error", "Invalid quota response.");
      }
      if (!value || typeof value !== "object" || Array.isArray(value))
        return fail("provider-error", "Invalid quota response.");
      return ok(record(value));
    })();
    return await Promise.race([work, aborted]);
  } catch {
    return fail(
      context.signal.aborted ? "cancelled" : "network-error",
      context.signal.aborted ? "Quota request cancelled." : "Could not retrieve quota.",
      !context.signal.aborted,
    );
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
