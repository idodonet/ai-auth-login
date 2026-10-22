# SDK reference

A TypeScript package that owns provider login state and returns an OpenAI SDK
client. Requires Node.js 22 or newer. The SDK opens no HTTP port; OAuth callback
listeners and the AI Studio WebSocket relay are separate resources.

Default provider HTTP uses a bundled native helper linked to the pinned
CLIProxyAPI Go implementation. Claude request preparation uses its original
executor, including signing, cache controls, system transformations, feature
betas and tool aliases. The prepared signed bytes are sent without reserializing.
The helper uses the upstream provider-specific HTTP/TLS clients, including
Claude's custom inference and OAuth transports, Codex uTLS, Antigravity HTTP/1.1,
and Devin compression policy. Other providers retain Go HTTP/2 negotiation.

The helper communicates through private stdio, with bounded streaming frames and
up to eight session-owned workers. Cancellation terminates the active worker;
logout and close release workers. This does not replace global fetch. Standard
Go environment proxy handling (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) applies.
An explicit session or SDK `fetch` replaces network transport, while Claude body
preparation and Antigravity schema cleanup still use the helper. AI Studio's
browser companion continues to use browser fetch.

Published packages bundle macOS, Linux and Windows binaries for x64 and arm64;
consumers do not need Go. Building from a checkout requires Go 1.26 or newer and
module-download access on the first build. `npm run build:native` builds the host
binary; packing builds all six targets. Other architectures and environments
that prohibit child processes are not supported by the default transport.

SDK `timeout` covers the entire operation, including stream consumption and
continuation attempts. Its default is ten minutes; session metadata operations
also have a ten-minute deadline. Automatic retries do not extend that deadline.
Antigravity and xAI client-version refreshes use public metadata, a ten-second
deadline, and the pinned fallback version while refresh runs. Refresh is lazy
on default-transport activity, without a perpetual background timer. Custom
fetch implementations retain the cached or fallback version.

```ts
import { ProviderSession } from "ai-auth-login";

const session = new ProviderSession({ state: previouslySavedJSON });
session.onStateChange((state) => {
  // Persist this secret JSON string; null means remove the saved login.
  // Serialize asynchronous storage writes and handle their errors here.
  persistState(state);
});

const auth = await session.checkAuth();
if (!auth.ok) showError(auth.error.message);
else if (!auth.value.valid) {
  const started = await session.beginAuth("codex");
  if (!started.ok) showError(started.error.message);
  else {
    const login = started.value;
    openBrowser(login.url);
    const completed =
      login.kind === "callback"
        ? await login.complete(await askForCallbackURL())
        : await login.wait();
    if (!completed.ok) showError(completed.error.message);
  }
}

const created = await session.createSDK({ timeout: 60_000, maxRetries: 2 });
if (created.ok) {
  const models = await session.listModels();
  // sdk.models.list() uses the same discovery source; no separate SDK needed.
  if (models.ok && models.value[0]) {
    const answer = await created.value.responses.create({
      model: models.value[0].id,
      input: "Hello",
    });
    console.log(answer.output_text);
  }
}
await session.close();
```

`ProviderSession.listProviders()` describes every built-in provider's connection
methods, SDK endpoints, model discovery, and quota availability. Aliases
`kimi.com` and `kimi.ai` resolve to `kimi` and `kimi-ai` respectively.
See [the compatibility matrix](compatibility.md) before choosing a provider.

## API keys and other connections

```ts
await session.connect("gemini", { kind: "api-key", apiKey });
await session.connect("openai-compatibility", {
  kind: "api-key",
  apiKey,
  baseURL: "https://your-upstream.example/v1",
});
await session.connect("vertex", {
  kind: "service-account",
  serviceAccount: serviceAccountJSON,
  project: "your-project",
  location: "us-central1",
  interactions: true, // Optional Vertex native Interactions support.
});
// Device login:
const device = await session.beginAuth("kimi", { method: "device" });
if (device.ok && device.value.kind === "device") {
  console.log(device.value.url, device.value.userCode);
  const completed = await device.value.wait();
}
```

Custom upstream configuration requires its own base URL; SDK URL and credentials
remain internally controlled. Generic OpenAI-compatible requests preserve the
SDK HTTP path, body, status, content type, multipart content, and streaming.
Endpoint availability still depends on the configured server.

## Persistence and lifecycle

State is opaque JSON **containing credentials**. Save it securely, without
parsing its private fields. Restoration validates state structure and version.
Unsupported state versions and malformed state require a new login; current
versions are encoded internally. Do not assume compatibility with CLIProxyAPI's
Go credential files. Successful login records its time; refresh does not replace
that time. Failed login keeps the previous account.

Package operations return `Result<T>` for expected failures, with safe messages,
error codes, and retryability. OpenAI SDK requests retain OpenAI's normal thrown
errors. Network failures during auth checking differ from invalid credentials.

`onStateChange()` returns an unsubscribe function for removing one listener while
the session remains open. `close()` removes every listener, cancels owned work,
and releases provider resources. It is idempotent and preserves saved state.
SDK clients created by a closed session cannot send further requests.
`logout()` clears the saved account and emits `null`. Storage work started by
listeners belongs to the application and must be awaited there.

`getAccount()` returns available account metadata or `null`. Unknown fields are
`null`. `getQuota()` returns explicit unsupported status when the provider has
no numeric quota source for that credential type. A provider descriptor's
`quota: true` means an implementation exists; check the returned `supported`
for the current connection. Subscription quota supports Codex OAuth,
Claude OAuth, Antigravity, xAI OAuth billing, Kimi/Kimi AI, Meta device login,
and Devin. The returned fields distinguish different observations:

- `windows`: subscription limits. Optional `id`, `group`, `description`, and
  `scope` preserve bucket identity and shared feature scope. A scope is not
  necessarily a model ID. Antigravity emits one window per reported bucket,
  not per catalog model; additional groups are preserved dynamically.
- `balances`: financial balances or spending budgets, with explicit `credits`,
  `usd-cents`, or `usd` units and optional `unlimited` status.
- `usageBreakdown`: product usage shares (`usedPercent`), not independent
  remaining quotas.
- `warnings`: partial source failures, with a source label and sanitized message,
  when another source still returned usable data.

Optional arrays may be absent. Unknown values remain `null`; zero means zero.
`resetsAt` is an ISO timestamp for local countdowns. Consumers that previously
rendered financial rows from `windows` must also render `balances`; xAI product
rows now come from `usageBreakdown`. Raw provider labels, including xAI's
`USAGE_PERIOD_TYPE_WEEKLY`, are retained.

A quota operation has a 60-second total deadline including authentication wait.
Individual JSON quota attempts have 15-second deadlines. Closing or logging out
of a session cancels its owned quota wait; a timed-out quota caller does not
cancel a shared authentication refresh still needed by another caller.
`getStats()` counts upstream SDK request attempts, including SDK retries and
resource operations such as video retrieval/download;
account, quota, and model discovery requests are excluded.

## Automatic stream recovery

Existing streaming Chat Completions and Responses calls recover interrupted text
output automatically on every provider's SDK transport. No application helper or
retry loop is required. If the upstream closes without a completion marker, the
package keeps delivered text, waits briefly, and sends a new request containing
the original input, partial assistant answer and a continuation instruction.
Responses output is combined into one event timeline and final response. After
recovery, the final Responses ID belongs to the last upstream request. Local replay
stores the combined completed output; remote retrieval of that ID, where supported,
returns the individual upstream result.

The default budget is three additional requests, with one-, two-, and four-second delays.
Set `createSDK({ streamRetries: 0 })` to disable recovery, or supply another
nonnegative integer to change the budget. OpenAI SDK `maxRetries` still governs
HTTP failures before a streaming response; `streamRetries` governs interrupted
response bodies. Continuation attempts count as upstream SDK requests.

Normal completion, output-token limits, safety stops and explicit upstream errors
remain visible and are not treated as missing completion markers. Aborting the
request, ending iteration, closing the session or changing accounts stops recovery.
Tool calls, tool history, structured JSON output, background/conversation-managed
Responses and generated audio/images are not automatically continued. Native HTTP routes and WebSockets retain their own
protocol behavior.

Continuation creates a new generation; it cannot resume a server's hidden state
or guarantee exact wording, no repetition, or valid syntax across the join. It
resends the original input, including attached audio, and consumes additional
quota. Do not stack an unbounded application retry loop on top of it. If every
attempt is interrupted, iteration throws while text already delivered remains
available to the caller.

## AI Studio browser relay

```ts
// Node application:
const relay = await session.connect("aistudio", { kind: "relay" });
if (!relay.ok) throw new Error(relay.error.message);
const privateConnection = session.getConnection();
// Transfer this ephemeral secret only to your signed-in AI Studio browser.
```

```ts
// Bundle/run inside the signed-in https://aistudio.google.com browser context:
import { connectAIStudioBrowser } from "ai-auth-login/aistudio-browser";
const disconnect = connectAIStudioBrowser(privateConnection);
// Later, disconnect() releases browser resources; session.close() releases Node resources.
```

The connection token is private. Browser-side authentication and Google CORS
behavior require live verification. External relay URLs are not supported;
`connect({ kind: "relay" })` creates an owned loopback listener.

## Public API reference

```ts
new ProviderSession({ state?, fetch? });
ProviderSession.listProviders(): readonly ProviderDescriptor[];
session.provider: Provider | null;
session.checkAuth(): Promise<Result<AuthStatus>>;
session.beginAuth(provider, { method?: "callback" | "device" }): Promise<Result<AuthSession>>;
session.connect(provider, credentials): Promise<Result<void>>;
session.createSDK(options?): Promise<Result<OpenAI>>;
session.getAccount(): Promise<Result<Account | null>>;
session.getQuota(): Promise<Result<Quota>>;
session.listModels(): Promise<Result<readonly Model[]>>;
session.getStats(): SessionStats;
session.getConnection(): RelayConnection | null;
session.exportState(): SavedState | null;
session.onStateChange(listener): () => void;
session.logout(): Promise<void>;
session.close(): Promise<void>;
```

`Account.lastAuthenticatedAt` exposes successful login time without exposing
private state. Constructor `fetch` supplies the transport for auth, account,
quota, discovery, and model requests. A `createSDK({ fetch })` override applies
to that SDK's transport. Neither allows SDK base URL or auth replacement.
See compatibility notes for providers whose API-key validation is structural
rather than a remote credential check.

## Runnable examples

Build with `npm run build`, then use Node.js 22.18+ (or Node.js 24) to run TypeScript directly:

```sh
PROVIDER_STATE='your-saved-state-json' MODEL=your-model node examples/sdk.ts
node examples/basic.ts
```

Run these commands from the repository root. [sdk.ts](../examples/sdk.ts) restores saved state and sends a Responses request. [basic.ts](../examples/basic.ts) supports restored state, callback/device login, or an API-key upstream. It saves credentials to `AUTH_STATE_FILE` (default `.provider-state.json`) using restricted file permissions and serialized writes.

## Token counts and native APIs

```ts
const count = await session.countTokens({
  model: "your-model",
  messages: [{ role: "user", content: "Hello" }],
});
if (count.ok) console.log(count.value.inputTokens, count.value.estimated);
```

Counting accepts Chat or Responses input and never starts inference. Native
counts are provided by Claude, Kimi, Google and Antigravity; Codex, xAI, Meta,
Devin and generic upstreams return BPE text/schema estimates. Estimates omit
multimodal tokens and protocol overhead. This session operation, like quota
queries, does not increment SDK inference request counters.

The SDK's low-level `post()` reaches provider-native JSON APIs:

```ts
if (created.ok) {
  // Claude/Kimi:
  await created.value.post("/messages/count_tokens", {
    body: { model: "your-model", messages: [{ role: "user", content: "Hello" }] },
  });
  // Gemini-family providers; move outside the SDK's /v1 prefix:
  await created.value.post("/../v1beta/models/your-model:generateContent", {
    body: { contents: [{ role: "user", parts: [{ text: "Hello" }] }] },
  });
  // Gemini Interactions uses /../v1beta/interactions.
  // Vertex also exposes native Interactions after connect({ interactions: true, ... }):
  await created.value.post("/interactions", {
    body: { model: "your-gemini-model", input: "Hello" },
  });
  // Antigravity exposes the same path as a GenerateContent protocol bridge:
  await created.value.post("/interactions", {
    body: { model: "your-model", input: "Hello", store: false },
  });
}
```

These routes use the connected provider's native payload and response format.
Vertex native Interactions supports API keys and service accounts. It uses
the global `v1beta1` endpoint even when GenerateContent uses a regional location;
an API-key connection may optionally include `project`. Streaming adds `?alt=sse`
and requires `body.stream: true` plus the low-level SDK request's `stream: true`
option. The default API revision is `2026-05-20`; an explicit `Api-Revision`
request header is forwarded. Ordinary Chat, Responses and count requests keep
their GenerateContent/CountTokens routes. The opt-in flag persists in saved state.
Antigravity's bridge uses the pinned Go request and response translators and
supports native Interactions JSON/SSE, tools, signed thinking and supported
embedded media. Pass full input history, including returned steps/signatures,
or a `previous_interaction_id` saved by local replay in the same scope. With
replay disabled, this bridge still requires full input history. Stored/background
agent jobs fail explicitly. Stream response translation owns a separate native
worker and releases the upstream reader on completion/cancellation; it does not
consume an additional slot from the HTTP worker pool. Like other native routes,
this route does not automatically retry interrupted generations.
Blocked Antigravity Interactions prompts surface as explicit `content_filter`
errors. A blocked stream terminates without waiting for its HTTP connection to end.
Unsupported paths fail explicitly. Preserve full Responses output items when
continuing a translated conversation, including reasoning `encrypted_content`
and function-call `thought_signature`; display summaries cannot replace signed
native thinking. Claude/Antigravity also implement `responses.compact()` and
Responses `compaction_trigger` input. Compact creates a summary, so context can
lose detail. Codex/xAI compact forwards to the upstream's native API.

## Durable conversation and reasoning replay

Replay is enabled inside `ProviderSession` by default. Completed Chat, Responses,
native Messages, GenerateContent and Interactions turns are saved atomically in
local files, including opaque reasoning items, signed thinking blocks and tool
signatures exposed by those protocols. Matching full histories regain missing
state only when the account, model, conversation scope, visible prefix and tool
schemas match. Existing caller-supplied reasoning wins. Tool arguments/results
are treated as opaque data. Interrupted or failed streams are not committed.

Responses `previous_response_id` and Interactions `previous_interaction_id` can
use locally completed history after recreating the session or restarting the
process. The package expands that history before provider dispatch. Unknown,
expired, oversized or differently scoped IDs fail with HTTP 409; supply full
history instead. This is local continuation storage, not upstream retrieval,
delete/background-job support. Remote conversations created outside this package
are not imported automatically.

```ts
const session = new ProviderSession({
  state: savedState,
  // Optional; without this, the user's local data directory is used.
  replay: { directory: "/application/private/replay", ttlMs: 3_600_000, maxEntries: 1024 },
});
const client = await session.createSDK({ conversationId: "customer-42/thread-7" });
```

Use a stable `conversationId` for a shared account serving independent users or
threads, and reuse it after restart. Session/conversation headers can also supply
scope. Without an explicit scope, exact histories and response IDs are isolated
by account, model and protocol. Separate protocols do not share ID namespaces.
Credential refresh retains stable account identity; switching accounts does not
reuse another account's state.

Defaults: one-hour retention, 1024 records shared between history/ID entries,
4 MiB per record and 512 history items. Streams also have a 4 MiB capture budget.
Oversized turns still work but are not persisted. Files contain conversation and
reasoning content; newly created directories/files use 0700/0600 permissions on
POSIX and are not encrypted. The default directory is
`$XDG_DATA_HOME/ai-auth-login/replay`, or `~/.local/share/ai-auth-login/replay`;
Windows uses `%LOCALAPPDATA%/ai-auth-login/replay`. Storage failures are explicit
and suppress SDK HTTP retries, so a failed save does not regenerate a completed
operation. `replay: false` disables local persistence and restoration, retaining
caller-owned/native protocol behavior. Logout closes runtime resources; durable
records remain until expiry/eviction. Filesystem retention cleanup runs on writes.

## Managed Responses execution

With the default native transport, ordinary SDK Codex/xAI Chat and Responses
requests use the pinned original Go WebSocket executors. The package owns reuse,
turn serialization, stale-connection reconnect and HTTP fallback when startup
returns an unsupported-upgrade status (404/405/426/501). Authentication and quota
errors do not trigger HTTP fallback. Once a stream starts, transport fallback
never repeats the operation. The existing three-attempt safe text-continuation
policy still applies; it cannot resume a hidden generation or replay tool work.

```ts
const client = await session.createSDK({
  conversationId: "thread-7", // Reuse this SDK or identity for connection reuse.
  responsesTransport: "auto", // default; "http" or strict "websocket" also available
});
```

The worker pool holds at most 32 managed conversations per session. Idle workers
expire after five minutes; active turns share the SDK deadline and cancellation.
Close/logout/account replacement release workers. A cancellation midway through
a turn discards its socket; the next turn reconnects with full supplied/restored
history. SDK counters count managed executions, including continuation attempts;
internal executor reconnect/fallback handshakes are not separate counter entries.
Other HTTP endpoints and providers retain their established transport. A custom
`fetch` keeps HTTP execution in `auto` mode; strict managed WebSockets require the
package's native transport. The raw socket API below remains available for callers
that want to own native events and reconnection themselves.

## Responses WebSocket

```ts
const connected = await session.openResponsesSocket({
  signal,
  // Optional provider conversation/turn metadata; credentials remain session-owned.
  headers: { "session-id": "your-conversation-id" },
});
if (connected.ok) {
  const socket = connected.value;
  socket.on("message", (data) => console.log(JSON.parse(data.toString())));
  socket.on("error", (error) => console.error(error.message));
  socket.send(
    JSON.stringify({
      type: "response.create",
      model: "your-model",
      store: false,
      instructions: "",
      input: [{ role: "user", content: "Hello" }],
    }),
  );
  // Close when this conversation is done; session.close()/logout() also close it.
  // socket.close();
}
```

The returned Node.js `ws` object supports Codex and xAI native Responses events.
Its provider connection runs through the bundled Go/Gorilla transport, matching
CLIProxyAPI's TLS, proxy, upgrade and compression policy. Private stdio connects
the object to Go; no listening port is opened. Compression is negotiated upstream
for reads, with writes uncompressed. Text/binary, ping/pong and close reasons are
preserved. Socket workers are separate from the HTTP worker pool.

Opening returns structured errors; later errors/events use `ws` listeners. The
handshake deadline is 30 seconds. Codex has the upstream five-minute per-message
read deadline; xAI has no synthetic read deadline. Established sockets do not
inherit the ten-minute metadata deadline. Caller signals and session lifecycle
still cancel them. An HTTP `fetch` override does not replace WebSocket transport.

The optional headers forward Codex session/beta/turn metadata or xAI conversation
identity. Authorization/account identity stay credential-owned, and Codex applies
the pinned default configured UA/originator policy after header selection.
The raw socket is separate from SDK HTTP streaming and HTTP counters. Native
message payloads and reconnection belong to the caller; messages are not replayed
silently after a disconnect.

xAI `audio.speech.create()` supports mp3, wav and pcm, and maps OpenAI voice names
to Grok voice IDs. Binary audio, upstream errors and cancellation are preserved.

Native Messages, GenerateContent and Interactions streams also release their
reader at a protocol terminal event rather than waiting for HTTP EOF, including
when local replay is disabled. Incomplete/invalid tool argument state is not
committed to replay. Per-request `session-id`, `session_id` and `x-grok-conv-id`
headers override the SDK conversation default consistently for both replay and
managed execution.

Claude uses a pooled HTTP transport, not provider WebSockets. A completed HTTP
connection can be reused if the response was drained; cancellation/truncation may
close it. Antigravity follows CLIProxyAPI's default short HTTP connection policy
with idle pooling disabled. This package does not expose the Go server's optional
Antigravity connection-pool configuration.
