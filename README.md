# ai-auth-login

Provider login and an OpenAI SDK client in one TypeScript package. Connect with browser login, an API key, a service account, or an AI Studio browser relay. The SDK uses a private native helper for provider HTTP/WebSocket connections and Claude request preparation, without a proxy server. Completed conversation/reasoning state is persisted locally by default; Codex/xAI SDK requests also manage WebSocket reuse, reconnect and safe HTTP fallback. See [replay and transport options](docs/sdk.md#durable-conversation-and-reasoning-replay).

Requires Node.js 22 or newer on macOS, Linux or Windows (x64/arm64). Published packages include the helper; building this checkout also requires Go 1.26 or newer. Provider support is listed in the [compatibility matrix](docs/compatibility.md).

## CLI demo

The bundled demo lets you connect providers, inspect account/quota details, and stream chat in independent tabs. After the package is published:

```sh
npx ai-auth-login
```

![Kimi provider demo with sample account and chat data](docs/images/demo.png)

The screenshot uses fictional account and conversation data.

It opens `http://127.0.0.1:4317` in your browser. Use `--no-open` to open the URL yourself, or `--port 4320` to choose another port. Stop it with Ctrl+C. Browser local storage retains credentials and messages; use a trusted browser profile.

This checkout has not been published. To run the bundled demo locally:

```sh
npm ci
npm ci --prefix demo
npm run build:demo
node dist/cli.js
```

See the [demo guide](docs/demo.md) for development and local upstream checks.

## Authentication

After publication, install with `npm install ai-auth-login`. Restore saved state, check whether it is still valid, and log in if needed:

```ts
import { ProviderSession } from "ai-auth-login";

const session = new ProviderSession({ state: savedState });
session.onStateChange(saveState);

// Session operations return their result directly and throw SessionError on failure.
const auth = await session.checkAuth();

if (!auth.valid) {
  const login = await session.beginAuth("codex", { method: "callback" });

  if (login.kind === "callback") {
    openBrowser(login.url);
    await login.complete(await askForCallbackURL());
  }
}
```

`auth.valid` reports whether the saved credentials are still valid; failures throw a `SessionError` with a machine-readable `code`. `savedState` is opaque JSON containing secrets. Your application supplies `saveState`, `openBrowser`, and `askForCallbackURL`; save state securely and remove it when the listener receives `null`.

## SDK

Use the authenticated session to create an OpenAI SDK client:

```ts
const client = await session.createSDK();
const answer = await client.responses.create({
  model: "your-model",
  input: "Hello!",
});
console.log(answer.output_text);

await session.close();
```

The [login example](examples/basic.ts) shows browser/device login and state persistence; the [short SDK example](examples/sdk.ts) shows a request using saved state. The [SDK reference](docs/sdk.md) covers the full API and lifecycle. Package operations throw `SessionError` (with `code`, `retryable`, and upstream `status`/`retryAfterSeconds` when present); OpenAI SDK requests throw the usual SDK errors.

[Contributing](CONTRIBUTING.md) covers code style, checks, and the release process.

Provider behavior and catalogs are ported from [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). MIT licensed; upstream attribution is preserved in [NOTICE](NOTICE).
