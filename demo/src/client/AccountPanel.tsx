import React, { useState, useEffect } from "react";
import type { Quota, SessionView } from "../shared/types";
export function AccountPanel({
  session,
  now,
  busy,
  online,
  refresh,
}: {
  session?: SessionView;
  now: number;
  busy?: boolean;
  online: boolean;
  refresh: () => void;
}) {
  const [expanded, setExpanded] = useState(window.innerWidth > 760);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 761px)");
    const change = () => setExpanded(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return (
    <aside>
      <details
        className="account-details"
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary>Account & usage</summary>
        <span className="eyebrow">CONNECTION DETAILS</span>
        <h2>Your account</h2>
        <dl>
          <dt>Account ID</dt>
          <dd>{session?.account?.id ?? "Unknown"}</dd>
          <dt>Free account</dt>
          <dd>
            {session?.account?.isFree === null || session?.account?.isFree === undefined
              ? "Unknown"
              : session.account.isFree
                ? "Yes"
                : "No"}
          </dd>
          <dt>Email</dt>
          <dd>{session?.account?.email ?? "Unknown"}</dd>
          <dt>Plan</dt>
          <dd>{session?.account?.plan ?? "Unknown"}</dd>
          <dt>Last authenticated</dt>
          <dd>
            {session?.account?.lastAuthenticatedAt
              ? new Date(session.account.lastAuthenticatedAt).toLocaleString()
              : "Unknown"}
          </dd>
        </dl>
        <div className="divider" />
        <h2>Usage & quota</h2>
        <QuotaDetails quota={session?.quota} now={now} />
        <button className="refresh" disabled={busy || !online} onClick={refresh}>
          ↻ Refresh account
        </button>
        <div className="divider" />
        <h2>This session</h2>
        <dl>
          <dt>Requests sent</dt>
          <dd>{session?.stats.requestsSent ?? 0}</dd>
          <dt>Requests failed</dt>
          <dd>{session?.stats.requestsFailed ?? 0}</dd>
          <dt>Started</dt>
          <dd>
            {session?.stats.startedAt ? new Date(session.stats.startedAt).toLocaleString() : "—"}
          </dd>
        </dl>
        <p className="privacy">
          Credentials stay in this local demo server. Saved sessions in this browser contain
          secrets.
        </p>
      </details>
    </aside>
  );
}
export function QuotaDetails({ quota, now }: { quota?: Quota | null; now: number }) {
  if (!quota) return <p>Not checked</p>;
  if (!quota.supported) return <p>Quota reporting unsupported</p>;
  const groups = new Map<
    string,
    { group?: Quota["windows"][number]["group"]; windows: Quota["windows"][number][] }
  >();
  for (const window of quota.windows) {
    const key = window.group ? `group:${window.group.id}` : "ungrouped";
    let entry = groups.get(key);
    if (!entry) {
      entry = { group: window.group, windows: [] };
      groups.set(key, entry);
    }
    entry.windows.push(window);
  }
  return (
    <>
      {Boolean(quota.warnings?.length) && (
        <div role="status">
          <p>Some usage information is unavailable.</p>
          {withKeys(quota.warnings!, (warning) => warning.source).map(({ key, value }) => (
            <p key={key}>{value.message}</p>
          ))}
        </div>
      )}
      {!quota.windows.length && <p>No quota windows reported</p>}
      {[...groups].map(([key, { group, windows }]) => (
        <section key={key} aria-label={group?.name ?? "Quota windows"}>
          {group && <h3>{group.name}</h3>}
          {group?.description && <p>{group.description}</p>}
          {withKeys(
            windows,
            (window) =>
              window.id ??
              JSON.stringify([window.name, window.model, window.scope, window.durationSeconds]),
          ).map(({ key, value: window }) => (
            <div className="quota" key={key}>
              <strong>{window.name}</strong>
              {window.description && <small>{window.description}</small>}
              <span>{remainingLabel(window)}</span>
              {window.remainingPercent !== null && (
                <progress
                  aria-label={`${window.name} remaining quota`}
                  max="100"
                  value={window.remainingPercent}
                />
              )}
              {window.model && <small>{window.model}</small>}
              {window.scope && window.scope !== window.model && <small>{window.scope}</small>}
              <small>{resetLabel(window.resetsAt, now)}</small>
            </div>
          ))}
        </section>
      ))}
      {Boolean(quota.balances?.length) && (
        <section aria-label="Balances and budgets">
          <h3>Balances & budgets</h3>
          {withKeys(quota.balances!, (balance) => balance.id ?? balance.name).map(
            ({ key, value: balance }) => (
              <div className="quota" key={key}>
                <strong>{balance.name}</strong>
                <span>{balance.unlimited ? "Unlimited" : remainingLabel(balance)}</span>
                {!balance.unlimited && balance.remainingPercent !== null && (
                  <progress
                    aria-label={`${balance.name} remaining balance`}
                    max="100"
                    value={balance.remainingPercent}
                  />
                )}
                {balance.resetsAt && <small>{resetLabel(balance.resetsAt, now)}</small>}
              </div>
            ),
          )}
        </section>
      )}
      {Boolean(quota.usageBreakdown?.length) && (
        <section aria-label="Usage breakdown">
          <h3>Usage breakdown</h3>
          {withKeys(quota.usageBreakdown!, (usage) => usage.name).map(({ key, value: usage }) => (
            <div className="quota" key={key}>
              <strong>{usage.name}</strong>
              <span>
                {usage.usedPercent === null ? "Usage unknown" : `${usage.usedPercent}% used`}
              </span>
              {usage.usedPercent !== null && (
                <progress aria-label={`${usage.name} usage`} max="100" value={usage.usedPercent} />
              )}
            </div>
          ))}
        </section>
      )}
    </>
  );
}
function withKeys<T>(values: readonly T[], identity: (value: T) => string) {
  const occurrences = new Map<string, number>();
  return values.map((value) => {
    const id = identity(value);
    const occurrence = occurrences.get(id) ?? 0;
    occurrences.set(id, occurrence + 1);
    return { key: JSON.stringify([id, occurrence]), value };
  });
}
function remainingLabel(value: {
  remainingPercent: number | null;
  remaining: number | null;
  limit: number | null;
  unit: string | null;
}) {
  if (value.remaining !== null) {
    const amount = (number: number) =>
      value.unit === "usd-cents"
        ? `$${(number / 100).toFixed(2)}`
        : value.unit === "usd"
          ? `$${number.toFixed(2)}`
          : String(number);
    const unit = value.unit === "usd-cents" || value.unit === "usd" ? "" : ` ${value.unit ?? ""}`;
    return `${amount(value.remaining)}${value.limit !== null ? ` / ${amount(value.limit)}` : ""}${unit} remaining${value.remainingPercent !== null ? ` (${value.remainingPercent}%)` : ""}`;
  }
  return value.remainingPercent !== null
    ? `${value.remainingPercent}% remaining`
    : "Remaining unknown";
}
function resetLabel(resetsAt: string | null, now: number) {
  const reset = resetsAt ? Date.parse(resetsAt) : NaN;
  return Number.isFinite(reset) ? `Resets in ${duration(reset - now)}` : "Reset time unknown";
}
function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ${seconds % 60}s`;
}
