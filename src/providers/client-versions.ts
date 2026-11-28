// CLIProxyAPI 8.1.2: misc/antigravity_version.go and executor/helps/xai_version.go.
type Client = "antigravity" | "xai";
// Management-center 714de076 quota requests use this profile, independently of generation.
export const antigravityQuotaUserAgent = (): string => "antigravity/hub/2.23.0 darwin/arm64";
const fallback = { antigravity: "2.34.0", xai: "1.0.46" };
// Changelists belong to specific Hub releases, not to the latest manifest in
// general (CLIProxyAPI 8.1.2: newer entries verified from language_server
// --stamp build metadata). Unmapped releases fall back to the highest mapped
// (version, changelist) pair so the User-Agent always carries a cl= value.
const changelists: Record<string, string> = {
  "2.23.0": "998057262",
  "2.24.0": "1000335682",
  "2.29.0": "1013060670",
  "2.32.1": "1021296516",
  "2.32.2": "1022991777",
  "2.33.0": "1023160026",
  "2.34.0": "1026637980",
};
const versions = { ...fallback };
let antigravityExpires = 0;
const refreshed = { antigravity: 0, xai: 0 };
const pending = new Set<Client>();
const semver = (version: string): [number, number, number] | null => {
  const parts = version.split(".").map(Number);
  return parts.length === 3 && parts.every((part) => Number.isInteger(part))
    ? (parts as [number, number, number])
    : null;
};
// Pair the live manifest version with its build's changelist; an unknown
// release resolves to the most recent known release instead of dropping cl=.
export const clientVersion = (client: Client): string => {
  if (client !== "antigravity") return versions[client];
  if (changelists[versions[client]]) return versions[client];
  const best = Object.keys(changelists)
    .map((version) => ({ version, semver: semver(version) }))
    .filter((entry): entry is { version: string; semver: [number, number, number] } =>
      Boolean(entry.semver),
    )
    .sort(
      (a, b) => b.semver[0] - a.semver[0] || b.semver[1] - a.semver[1] || b.semver[2] - a.semver[2],
    )[0];
  return best?.version ?? fallback.antigravity;
};
export const antigravityUserAgent = (): string => {
  const version = clientVersion("antigravity");
  const changelist = changelists[version];
  return `antigravity/hub/${version} (aidev_client; os_type=darwin; arch=arm64${changelist ? `; cl=${changelist}` : ""})`;
};

/** Refresh only while the default transport is in use; no global timers or account credentials. */
export function refreshClientVersion(client: Client, fetch: typeof globalThis.fetch): void {
  // Both upstream refresh intervals are three hours; Antigravity values expire after six.
  const ttl = 3 * 60 * 60_000;
  if (pending.has(client) || Date.now() - refreshed[client] < ttl) return;
  pending.add(client);
  refreshed[client] = Date.now();
  const url =
    client === "antigravity"
      ? "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml"
      : "https://registry.npmjs.org/@xai-official/grok/latest";
  void (async () => {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
        headers:
          client === "antigravity"
            ? { "User-Agent": "electron-builder", "Cache-Control": "no-cache" }
            : { Accept: "application/json", "User-Agent": "CLIProxyAPI" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const raw = await response.text();
      const version: unknown =
        client === "antigravity"
          ? raw.match(/^version:\s*['"]?(\d+\.\d+\.\d+)['"]?\s*$/m)?.[1]
          : JSON.parse(raw).version;
      if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return;
      if (client === "xai") {
        const [major, minor, patch] = version.split(".").map(Number);
        if (major === 0 || (major === 1 && minor === 0 && patch! < 13)) return;
      }
      versions[client] = version;
      if (client === "antigravity") antigravityExpires = Date.now() + 6 * 60 * 60_000;
    } catch {
      /* Retain the upstream fallback or last successful version. */
    } finally {
      if (client === "antigravity" && Date.now() >= antigravityExpires) {
        versions.antigravity = fallback.antigravity;
        antigravityExpires = Date.now() + 6 * 60 * 60_000;
      }
      pending.delete(client);
    }
  })();
}
