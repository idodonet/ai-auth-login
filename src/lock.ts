import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { NativeTransport } from "./native.js";

export interface CredentialLockOptions {
  /** Total time to wait for a busy credential. Default 120_000. */
  timeoutMs?: number;
  /** @deprecated The operating system now releases locks when the holder exits. */
  staleMs?: number;
  /** Poll interval while waiting. Default 100. */
  pollMs?: number;
  /** Override the lock directory (default: <data home>/ai-auth-login/locks). */
  directory?: string;
}

export class CredentialLockedError extends Error {
  readonly code = "credential-locked";
  constructor(message: string) {
    super(message);
    this.name = "CredentialLockedError";
  }
}

interface Lease {
  controller: AbortController;
  ready: Promise<void>;
  users: number;
}

const dataHome = (): string =>
  process.env.XDG_DATA_HOME ??
  (process.platform === "win32"
    ? (process.env.LOCALAPPDATA ?? homedir())
    : join(homedir(), ".local", "share"));

/** Stable across processes and access-token rotation. */
export function credentialLockKey(credentials: Record<string, unknown>): string {
  const project = typeof credentials.project === "string" ? credentials.project : "";
  const refresh = typeof credentials.refreshToken === "string" ? credentials.refreshToken : "";
  if (refresh)
    return createHash("sha256").update(`${refresh}|${project}`).digest("hex").slice(0, 24);
  const account = [credentials.accountId, credentials.email, credentials.accessToken].find(
    (value) => typeof value === "string" && value.trim(),
  );
  return createHash("sha256")
    .update(JSON.stringify([project, account]))
    .digest("hex")
    .slice(0, 24);
}

/** Independent instances contend for an OS lock. Calls on one instance share its lease. */
export class CredentialLock {
  private readonly directory: string;
  private readonly leases = new Map<string, Lease>();
  private readonly native = new NativeTransport();

  constructor(private readonly defaults: CredentialLockOptions = {}) {
    this.directory = defaults.directory ?? join(dataHome(), "ai-auth-login", "locks");
  }

  async acquire(
    key: string,
    options: CredentialLockOptions = {},
    signal?: AbortSignal,
  ): Promise<() => void> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.defaults.timeoutMs ?? 120_000);
    const waiting = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const directory = options.directory ?? this.directory;
    const file = join(directory, `${key}.advisory.lock`);
    let release: (() => void) | undefined;
    let abort: (() => void) | undefined;
    try {
      waiting.throwIfAborted();
      let lease = this.leases.get(file);
      if (!lease) {
        const controller = new AbortController();
        const pollMs = options.pollMs ?? this.defaults.pollMs ?? 100;
        const ready = mkdir(directory, { recursive: true, mode: 0o700 }).then(() => {
          controller.signal.throwIfAborted();
          return this.native.acquireCredentialLock(file, pollMs, controller.signal, () => {
            if (this.leases.get(file)?.controller === controller) this.leases.delete(file);
          });
        });
        lease = { controller, ready, users: 0 };
        this.leases.set(file, lease);
      }
      const acquired = lease;
      acquired.users++;
      let released = false;
      release = () => {
        if (released) return;
        released = true;
        if (--acquired.users > 0) return;
        if (this.leases.get(file) === acquired) this.leases.delete(file);
        acquired.controller.abort();
      };
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(waiting.reason);
        waiting.addEventListener("abort", abort, { once: true });
      });
      await Promise.race([acquired.ready, cancelled]);
      waiting.throwIfAborted();
      return release;
    } catch (error) {
      release?.();
      if (signal?.aborted) throw new CredentialLockedError("Credential lock wait was cancelled.");
      if (timeout.aborted)
        throw new CredentialLockedError(
          "Another process is actively using this Antigravity credential; timed out waiting for the lock.",
        );
      throw error;
    } finally {
      if (abort) waiting.removeEventListener("abort", abort);
    }
  }
}
