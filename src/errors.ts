import type { ErrorCode } from "./types.js";

/**
 * Thrown by the public {@link ProviderSession} API when an operation fails.
 * Carries the machine-readable `code`, whether the operation is `retryable`,
 * and the upstream HTTP `status` when one exists.
 */
export class SessionError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  constructor(error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    status?: number;
    retryAfterSeconds?: number;
  }) {
    super(error.message);
    this.name = "SessionError";
    this.code = error.code;
    this.retryable = error.retryable;
    if (error.status !== undefined) this.status = error.status;
    if (error.retryAfterSeconds !== undefined) this.retryAfterSeconds = error.retryAfterSeconds;
  }
}
