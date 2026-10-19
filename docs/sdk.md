# SDK reference

A TypeScript package that owns provider login state and returns an OpenAI SDK
client backed by an in-process transport. Requires Node.js 22 or newer.
The SDK transport opens no HTTP port. OAuth callback requirements and the
AI Studio WebSocket relay are separate provider-specific resources.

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
and Devin. Monetary amounts use `usd-cents`; other unknown units remain `null`.
`resetsAt` is an ISO timestamp for local
countdowns. `getStats()` counts upstream SDK request attempts, including SDK retries and
resource operations such as video retrieval/download;
account, quota, and model discovery requests are excluded.

## Automatic stream recovery

Existing streaming Chat Completions and Responses calls recover interrupted text
output automatically on every provider's SDK transport. No application helper or
retry loop is required. If the upstream closes without a completion marker, the
package keeps delivered text, waits briefly, and sends a new request containing
the original input, partial assistant answer and a continuation instruction.
Responses output is combined into one event timeline and final response. After
recovery, the final Responses ID belongs to the last upstream request; retrieving
that ID returns its individual output, rather than the combined local output.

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
}
```

These routes use the connected provider's native payload and response format.
Unsupported paths fail explicitly. Preserve full Responses output items when
continuing a translated conversation, including reasoning `encrypted_content`
and function-call `thought_signature`; display summaries cannot replace signed
native thinking. Claude/Antigravity also implement `responses.compact()` and
Responses `compaction_trigger` input. Compact creates a summary, so context can
lose detail. Codex/xAI compact forwards to the upstream's native API.

## Responses WebSocket

```ts
const connected = await session.openResponsesSocket({ signal });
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

This Node.js `ws` connection supports Codex and xAI native Responses events.
Opening returns structured errors; later socket errors/events use `ws` listeners.
It is separate from OpenAI SDK HTTP streaming and is excluded from HTTP request
counters. Reconnection and native request payloads belong to the caller.

xAI `audio.speech.create()` supports mp3, wav and pcm, and maps OpenAI voice names
to Grok voice IDs. Binary audio, upstream errors and cancellation are preserved.
