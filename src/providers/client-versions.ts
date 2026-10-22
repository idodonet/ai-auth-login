// CLIProxyAPI 20c9095: misc/antigravity_version.go and executor/helps/xai_version.go.
type Client = "antigravity" | "xai";
// Management-center 714de076 quota requests use this profile, independently of generation.
export const antigravityQuotaUserAgent = (): string => "antigravity/hub/2.23.0 darwin/arm64";
const fallback = { antigravity: "2.24.0", xai: "1.0.46" };
const versions = { ...fallback };
let antigravityExpires = 0;
const refreshed = { antigravity: 0, xai: 0 };
const pending = new Set<Client>();
export const clientVersion = (client: Client): string =>
  client === "antigravity" && Date.now() >= antigravityExpires
    ? fallback.antigravity
    : versions[client];
export const antigravityUserAgent = (): string => {
  const version = clientVersion("antigravity");
  const changelist = ({ "2.23.0": "998057262", "2.24.0": "1000335682" } as Record<string, string>)[
    version
  ];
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
