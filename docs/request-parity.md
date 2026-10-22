# Provider request parity

Current native reference: CLIProxyAPI v8.0.39,
`ceb045a129d43f805e93a5e4aef3a59b108f34f7` (latest release checked 2026-10-22).
Initial port: `e2bff0107bb307337aaa19018ccddd55f64253d5`.
Current quota reference: management center
`714de0760a3ce86094b178fb46f834d34bc4a2a5` (2026-10-21).
Dated sections below retain their original pins and evidence as historical records.

This audit compares request construction with those references. It does not
establish byte-for-byte equivalence with all CLIProxyAPI configuration branches,
official-client identity, account permissions, or compliance with provider terms.

## Initial corrections and retained behavior

| Provider                       | Request behavior                                                                                                                                                                                                                                                                                                                                         | Upstream source                                                                                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Antigravity                    | Initial Hub fallback 2.9.1 (current fallback recorded below); lazy manifest refresh; matching onboarding suffix/metadata; stable text-derived session IDs; agent/image request IDs; original Go schema cleaner scoped to tool/output schemas; user boundary turns for Gemini; count-only field stripping; remove Gemini maxOutputTokens as upstream does | `internal/misc/antigravity_version.go`, `internal/runtime/executor/antigravity_executor_request.go`, `antigravity_executor_tokens.go`, `internal/util/gemini_schema.go` |
| Claude                         | Original Go executor prepares native/translated bodies: signing, billing/system transformations, cache controls, native/helper/subagent classification, feature betas, credential identity, diagnostics policy and MCP tool aliases; original uTLS/header ordering used on wire                                                                          | `internal/runtime/executor/claude_executor_request.go`, `helps/claude_device_profile.go`, `helps/claude_credential_identity.go`                                         |
| Codex                          | OAuth TUI client version 0.163.0; API-key native identity policy retained; existing metadata allowlist and SSE negotiation retained                                                                                                                                                                                                                      | `internal/runtime/executor/codex_executor_request.go`                                                                                                                   |
| xAI                            | Fallback 1.0.46; lazy npm version refresh; explicit Accept/connection/conversation headers; Responses always requests SSE, collected for nonstream callers; strips unsupported continuation/cache/stop fields                                                                                                                                            | `internal/runtime/executor/helps/xai_version.go`, `xai_executor_request.go`, `xai_executor_execute.go`                                                                  |
| Kimi and Kimi AI               | Current distribution build version, explicit UA/Accept, Go-style OS/architecture labels                                                                                                                                                                                                                                                                  | `internal/auth/kimi/kimi.go`, `internal/runtime/executor/kimi_executor.go`                                                                                              |
| Meta                           | Existing generation identity retained; explicit JSON/SSE Accept and streaming cache-control                                                                                                                                                                                                                                                              | `internal/runtime/executor/meta_executor_execute.go`                                                                                                                    |
| Gemini / Interactions / Vertex | Core API authentication and native envelope retained; default HTTP requests no longer gain Fetch browser headers                                                                                                                                                                                                                                         | `internal/runtime/executor/gemini_executor.go`, `gemini_vertex_executor.go`                                                                                             |
| Devin                          | Existing Connect-RPC contract retained; tracing header; empty UA omitted on wire; automatic gzip negotiation disabled                                                                                                                                                                                                                                    | `internal/runtime/executor/devin_executor.go`, `helps/proxy_helpers.go`                                                                                                 |
| OpenAI-compatible              | Upstream default UA; credential-owned header overrides; local SDK Stainless metadata removed; JSON payload has known byte length; multipart/binary passthrough remains streaming                                                                                                                                                                         | `internal/runtime/executor/openai_compat_executor.go`                                                                                                                   |
| AI Studio                      | Browser relay retained; provider HTTP remains browser-owned, not Node transport                                                                                                                                                                                                                                                                          | `internal/runtime/executor/aistudio_executor.go`                                                                                                                        |

Antigravity quota now uses the management center's
`antigravity/hub/2.23.0 darwin/arm64` constant. xAI quota uses the shared current
client version, whose fallback is `1.0.46`. The old `cli/1.0.13` and pager/shell
`0.2.91` quota identities came from the earlier management-center pin and are
no longer current. Generation uses the server reference; Antigravity generation
has a `2.24.0` fallback and lazy manifest refresh. Kimi's version denotes this
distribution's build, not a claim that it is a particular Go server release.

Codex OAuth model discovery uses the pinned v8.0.39 Go registry getters and
plan mapping: free, plus, team/business/go, and pro (also the unknown-plan fallback).
These getters include upstream's built-in image models. With the default transport,
the original nonblocking updater refreshes from CLIProxyAPI's catalog sources every
three hours and retains embedded/last-good definitions on failure. Custom fetch
connections use the embedded catalog without background network requests. API-key
connections retain live endpoint discovery.

Codex's advertised client version is intentionally overridden to `0.163.0`, matching
the normalized version in the installed desktop's model cache (bundled executable:
`0.163.0-alpha.10.2`; separately installed shell CLI: `0.160.0`). This applies to
metadata discovery, HTTP generation and managed/raw WebSockets. It is newer than
the pinned CLIProxyAPI default, using its supported OAuth User-Agent override and per-credential header-policy
setting so its final header policy does not overwrite that version. API-key
requests retain the original native header policy. A
read-only comparison with the same demo account confirmed that `0.160.0` exposes
`gpt-6.1-sol`, `gpt-6-sol` and `gpt-6-luna`, absent with `0.154.0`. Registry listing
is model metadata, not proof of inference entitlement for every listed model.

## Transport and lifecycle

Default HTTP is executed by a private stdio helper linked to CLIProxyAPI v8.0.39
(`ceb045a`). It calls the original `NewUtlsHTTPClient`,
`NewAnthropicHttpClient`, `NewDevinHTTPClient`, and `NewProxyAwareHTTPClient`
constructors. Antigravity retains its default short-mode HTTP/1.1/no-ALPN policy
and disabled idle pooling. Claude inference retains upstream custom Node/OpenSSL
uTLS and ordered headers; its OAuth client has its own profile. Codex uses the
upstream ChatGPT uTLS/HTTP2 path. Other Go clients negotiate HTTP/2 normally.

Request bytes and captured Claude header casing survive IPC. Known request
lengths are preserved; multipart/binary input streams use bounded frames.
Go environment proxy selection applies. Response gzip, deflate, Brotli and zstd
are decoded without retaining encoded content lengths. Redirects strip credentials
across origins and reject replay of consumed upload streams. SDK deadlines remain
active during response bodies; abort kills the active helper; logout/close release
workers. Idle workers do not keep Node running. Custom fetch owns wire behavior;
AI Studio's browser relay remains browser-owned.

Claude preparations execute the pinned original executor against a capture-only
round tripper: preparation cannot contact a provider. This preserves the original
signing/normalization pipeline and sends the final signed bytes unchanged. SDK
response handling restores tool aliases and collects SSE for nonstream callers.
Completed response identifiers are retained in a bounded session cache and seeded
into helper workers for upstream continuity branches. No diagnostics state advances
on incomplete streams. The original executor deliberately omits previous-message
diagnostics without execution metadata or existing continuity tags; that policy is
preserved. API-key native token counting remains an SDK extension (Go estimates it
locally); OAuth native counting uses the original Go preparation.

Gemini completion and Responses completion terminate without requiring socket EOF.
Gemini multiple candidates are tracked before completion. Chat streams can still
carry a usage-only chunk after their finish reason. The SDK deadline covers all
continuations and body consumption; non-SDK metadata has a ten-minute bound.

## WebSocket comparison

The pinned executor has outbound provider WebSockets for Codex and xAI. No
other provider executor imports a WebSocket client. AI Studio's browser relay
is a separate incoming, owned-browser connection and retains that role.

| Behavior              | Implemented                                                                                                                                                                | CLIProxyAPI source                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Upstream connection   | Go/Gorilla v1.5.3; standard Go TLS/HTTP1 upgrade, environment proxy selection, 30-second handshake and TCP dial, 30-second TCP keepalive                                   | `codex_websockets_connection.go:newProxyAwareWebsocketDialer`                                                   |
| Compression           | Negotiate permessage-deflate with no context takeover; decode server compression; outgoing messages explicitly uncompressed                                                | `dialCodexWebsocket`, `xai_websockets_executor.go:dialXAIWebsocket`                                             |
| Codex upgrade         | OAuth configured UA 0.163.0 retained; WebSocket beta; canonical session headers and Mac-UA session fallback; account ID from selected OAuth credential; metadata allowlist | `codex_websockets_request.go:applyCodexWebsocketHeaders`, `codex_executor_request.go:applyCodexCloakingHeaders` |
| xAI upgrade           | Authorization/JSON content type, optional conversation ID; HTTP-only workspace identity headers omitted                                                                    | `xai_websockets_executor.go:applyXAIWebsocketHeaders`                                                           |
| Read lifetime         | Codex resets a five-minute read deadline for each message; xAI has no synthetic read deadline. No ten-minute absolute SDK metadata deadline on established sockets         | `codex_websockets_session.go:readUpstreamLoop`, `xai_websockets_executor.go:readUpstreamLoop`                   |
| Messages and controls | Text/binary, server compression, ping/pong and close codes/reasons preserved; abnormal disconnect stays abnormal; no Node-only 16 MiB message cap                          | Go/Gorilla message/control APIs                                                                                 |
| Ownership             | Dedicated socket workers do not consume the HTTP pool; abort, close, logout, account replacement and parent exit release connections                                       | SDK lifecycle mapped to upstream connection ownership                                                           |

Node `ws` remains the public API object but only talks over bounded private stdio
to an in-memory Go connection. No proxy/listening port is created. Go owns the
actual provider handshake, TLS and framing. The private inner connection does not
negotiate compression; this does not change upstream compression negotiation.

`openResponsesSocket({ headers })` accepts provider session/turn metadata; selected
credentials own authorization/account headers. Default Codex identity policy
matches a configured CLIProxyAPI executor. Optional server policy overrides remain
outside the SDK configuration surface. The raw API forwards native messages as
supplied; it does not silently replay messages or switch transports after a
connection failure. Multi-account server orchestration is a separate concern.

Local fixture checks cover both provider TLS/proxy upgrades, negotiated compression,
uncompressed writes, compressed reads, binary payloads, ping/pong, clean/abnormal
close, upgrade rejection, cancellation and worker cleanup. The existing 211 package
checks also exercise the public socket API and session close behavior.

## Follow-up verification (2026-10-20)

The module download origin for `v8.0.23` was checked against the pinned commit:
`d318bcc3afb9ea8782862f5e8cdb541afdc9dfa5`. This audit concerns that reference;
it does not assert parity with later upstream commits or every optional setting.

Additional local reproductions found and corrected these adapter-boundary defects:

- A fragmented WebSocket message followed by a disconnect could be finalized by
  closing its message writer after a failed read. The relay now uses the same
  `ReadMessage`/`WriteMessage` APIs as CLIProxyAPI, forwarding only complete messages.
- WebSocket keepalive pongs depended on the JavaScript consumer reading the socket.
  Go now sends automatic upstream pongs directly; Node automatic pongs are disabled
  on the private inner socket to avoid duplicate replies. Ping notifications remain
  visible through the public socket.
- An invalid legacy Claude device ID could cause Go to generate a new identity on
  every preparation. Credential checks now normalize the lowercase 64-hex identity
  and persist a replacement once, matching upstream credential-pool normalization.
- Antigravity version-cache expiry now returns the pinned fallback after six hours,
  matching the upstream getter. Lazy refresh uses the upstream three-hour interval;
  xAI registry refresh now includes its original JSON Accept header.
- Antigravity schema cleanup now follows all upstream native carrier spellings,
  including snake_case declarations/configuration and tool response schemas, with
  the original nested-tool wrapper. Cleanup remains confined to schemas so replayed
  argument values are preserved.

Each defect was reproduced before its fix. Follow-up checks exercise fragmented
messages, paused-consumer keepalives without duplicate pongs, persisted credential
identity, simulated cache expiry, and camel/snake schema carriers. The package's
normal regression and packaging checks complement these probes; neither establishes
live account permissions or full server-orchestration equivalence.

## Remaining differences and evidence limits

- This is pinned upstream behavior, not an assertion that every optional server
  configuration is enabled. Native helper platform/compiler builds and random
  request IDs are not compared byte-for-byte across machines.
- The SDK preserves caller-returned reasoning state. It does not recreate the Go
  server's multi-account persistent replay store, plugin hooks or optional policy
  configuration. Claude's default request transformation pipeline is reused rather
  than maintained as a second TypeScript implementation.
- Multi-account routing, credit fallback, Go plugins, optional cloaking policies,
  and advanced provider-specific tool bridges remain outside this SDK's parity
  claim. Consult the capability boundaries in `compatibility.md`.
- All 211 package fixtures pass. Local HTTP/TLS proxy captures verify Claude
  ordered headers/content length/signing, Claude OAuth transport, Codex HTTP/2,
  Antigravity HTTP/1.1 without ALPN, standard Go HTTP/2, four compression formats,
  HEAD and abort handling. TLS qualification used a temporary fixture CA in a
  probe-only helper; production trust verification was unchanged. These checks do not establish live OAuth,
  quota entitlements, provider acceptance, or account enforcement outcomes.

Protocol compatibility does not grant permission to use subscription credentials
through third-party applications. No header or TLS setting guarantees against
account restrictions.

## Broader provider audit (2026-10-20)

The follow-up covers every exposed provider, including both Kimi domains and both
Gemini protocols. It compares executor routing, native payloads, model catalogs,
quota/auth separation and shared HTTP/WebSocket ownership against the same pin.
It does not assert exhaustive equivalence of every translator/configuration branch.

| Provider             | Additional comparison and result                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kimi / Kimi AI       | Fixed missing Chat tool-history repair (empty assistants, missing tool IDs, required reasoning), Responses tool-output grouping, and native Messages normalization. Preparation now runs the original `KimiExecutor` with a capture-only transport. Existing local schema validation remains before dispatch.                                                                                                   |
| Meta                 | Fixed always-stream upstream negotiation for nonstream callers, omitted unsupported fields and native web-search normalization, including namespace tools. Original `MetaExecutor` preparation also preserves foreign Muse reasoning while sanitizing incompatible reasoning. Existing Responses normalization collects the upstream SSE.                                                                       |
| Gemini               | Original executor preparation now applies leading/trailing user turns, thought-signature sanitation, model output-token caps, native tool-schema conversion and count-specific stripping. The requested streaming mode is retained independently from the normalized wire body.                                                                                                                                 |
| Vertex               | Original API-key executor preparation supplies native Gemini validation, signatures and count stripping before the actual selected API-key/service-account request. Real credentials are never used in capture-only preparation. Fixed advertised Imagen models going to GenerateContent: `predict` instances/parameters and prediction-to-image conversion now work with JSON and a single terminal SSE event. |
| Devin                | Fixed waiting for HTTP EOF after a successful Connect end-stream trailer. The reader now returns at the trailer and cancels/releases its body, matching `consumeDevinFramesToInteractions`. Added missing gzip data/trailer support with upstream 16 MiB wire / 64 MiB decompressed limits and frame-flag validation. Missing trailers remain truncation errors.                                                |
| Claude / Antigravity | Rechecked native preparation/schema boundaries and existing callback/refresh/quota/count/continuation fixtures. The existing fixes remain; persistent server replay is outside the package's guarantee.                                                                                                                                                                                                         |
| Codex / xAI          | Rechecked HTTP versus raw WebSocket responsibilities, media paths and existing request/stream fixtures. No new transport changes in this follow-up; managed auto-executor orchestration remains a gap.                                                                                                                                                                                                          |
| Gemini Interactions  | Revision and native route match the pin. Existing conversion/terminal-state/recovery checks pass; strict tools remain explicitly unsupported.                                                                                                                                                                                                                                                                   |
| AI Studio            | Browser-owned relay, allowed routes, model pagination, token counts, cancellation and interrupted-stream recovery remain covered by local fixtures. No transfer of browser cookies into package state.                                                                                                                                                                                                          |
| OpenAI-compatible    | Native passthrough/auth ownership/model discovery and interrupted text recovery remain covered. Upstream API support is determined by the configured server.                                                                                                                                                                                                                                                    |

Preparation uses placeholder credentials and a hostname-restricted capture-only
RoundTripper returning a synthetic failure after recording the prepared request.
It cannot contact the provider. Normal dispatch applies the selected real
credentials afterward. The Kimi/Meta/Gemini/Vertex preparation helper returns only
the payload; transport and credential headers remain owned by the adapter.

Temporary local probes verify actual normalized Kimi Chat/Responses/Messages
payloads on both domains, Meta namespace-tool cleanup and SSE negotiation,
Gemini cap/boundary behavior without corrupting inline audio, Vertex count payloads,
SDK Imagen JSON/SSE image results, and Devin completing while HTTP stays open.
The existing 211 package checks and 13 demo checks pass. Existing acceptance
expectations were adjusted for Go's native snake_case tool declaration spelling
and retained Vertex model field; no new repository tests were added.

Important missing features, their impact and source paths are listed in
[server feature gaps](server-feature-gaps.md). That report is part of the parity
assessment: this package is not yet a complete replacement for the Go server.

### Preparation and completion review loop

Further public-SDK probes found four boundary defects and verified their fixes:

- A Kimi thinking-option rejection from the Go helper carried HTTP 400 but was
  thrown through Fetch as a connection failure. Preparation errors now have an
  internal typed boundary and become HTTP error responses in SDK dispatch;
  metadata/token-count operations also distinguish them from network failures.
  Invalid reasoning input returns `BadRequestError` without dispatch or SDK retry.
  Transport errors and cancellation retain their existing classification.
- Native Claude streaming could reach EOF, or an OpenAI `[DONE]` marker, before
  Anthropic `message_stop` and still finish successfully. The wrapper now raises
  the incomplete-stream error and does not commit continuity. Valid `message_stop`
  and explicit provider error events still terminate normally.
- Gemini Interactions token counting uses Gemini's CountTokens API in the original
  executor. It now shares the pinned Gemini count preparation and omits the
  Interactions-only `Api-Revision` header; tool/generation/safety stripping and
  system-instruction preservation match the other Gemini count path.
- Unread control-plane responses held native HTTP workers until the operation's
  deadline. Eight failed quota calls exhausted the worker pool; subsequent requests
  then waited or timed out. Error exits now cancel unused bodies across authorization,
  discovery, quota and count operations, including Codex device-poll pending statuses.
  xAI API-key validation also releases its unused successful model response. Inference
  responses returned to callers retain their bodies. This restores the response
  ownership supplied by Go's deferred body closes in the original executors.

Existing package checks pass. Temporary probes exercised both Kimi domains with
default SDK retry settings, counted zero provider requests for invalid input,
compared both Gemini count paths, and checked Claude truncated/valid terminal
events and continuity commits. A local native-pool reproduction failed after eight
uncancelled quota responses before the fix; afterward ten requests completed without
waiting for earlier deadlines. Public-session stress probes also completed twelve
requests each for xAI validation, Gemini/generic discovery failures and Kimi quota
failures. These are local protocol checks, not live-account
acceptance or proof that all documented server-feature gaps are resolved.

### Interactions routing and terminal-state review loop

Vertex now implements the pinned executor's opt-in native Interactions routing:
`connect("vertex", { ..., interactions: true })` supports both API keys and service
accounts, optional API-key project scoping, the global `v1beta1` URL and streaming
`?alt=sse`. API revision defaults/overrides follow the source. GenerateContent and
CountTokens retain their existing routing. The flag is validated and persisted;
native calls without opt-in fail before provider dispatch.

Gemini Interactions and Vertex native Interactions payload preparation run the
original executors against the capture-only transport. This repairs unsupported
input IDs: function calls use `id`, function results retain `call_id`, and unrelated
step/content IDs are removed. Caller argument data is preserved.

Additional Interactions response corrections:

- A completed translated stream now exits at `interaction.completed`/`finish` and
  cancels its reader instead of waiting for HTTP EOF. A before/after probe kept
  the upstream body open: the old wrapper stalled; the corrected wrapper finished.
- `incomplete`/`max_tokens` and safety finish reasons map to `length` and
  `content_filter`, matching the source rather than always reporting `stop`.
- Usage lookup includes `metadata.total_usage` and other upstream-supported
  envelope locations. A finish fixture previously reported zero tokens; it now
  reports the supplied input/output totals.
- Nested explicit provider errors and `response.failed` are preserved. These
  errors are not silently retried as truncated text. Usage accounting recognizes
  successful Interactions finish events and named terminal SSE events, so early
  reader release is not recorded as a request failure.

Compared sources: `gemini_vertex_executor.go:vertexInteractionsURL`,
`shouldExecuteVertexInteractions`, `executeInteractions`,
`internal/runtime/executor/helps/gemini_interactions.go`,
`internal/translator/common/interactions_usage.go`, and
`internal/translator/openai/interactions/chat-completions/openai_interactions_response.go`.
Local SDK probes cover API-key and service-account JSON/SSE, revision headers,
global versus regional routing, opt-in validation, request IDs, terminal states,
usage, request-failure counters and explicit-error retry behavior. Matching
upstream Go fixtures and existing package checks supplement those probes.
Live provider acceptance remains unverified.

### Antigravity native Interactions bridge review loop

Antigravity now accepts `/v1/interactions`, `/v1beta/interactions` and
`/v1beta1/interactions`. The original Antigravity executor prepares requests in
capture-only mode with placeholder credentials/project and no provider traffic;
normal dispatch then applies the selected real project and token. The capture
also chooses the upstream GenerateContent or streaming action, including the
original Claude nonstream-via-stream behavior. Ordinary Chat/Responses routing
does not go through this new bridge.

Response conversion uses the original `antigravity -> interactions` translators
for JSON and streaming, including tool names, thought signatures, images/media
and usage. Original/prepared request context travels in a length-prefixed body,
outside the small IPC command header. Each stream owns a dedicated translator
worker, avoiding deadlock with the eight HTTP workers. Completion releases the
upstream reader without requiring EOF; incomplete/malformed streams fail instead
of manufacturing a completion. The wrapper preserves token-limit/safety terminal
reasons that the pinned translator otherwise omits.

This is a protocol bridge, not a remote Interactions store. Full input histories
are supported. ID-only continuation, stored/background jobs and agent execution
remain explicit gaps and are rejected before backend dispatch. No automatic
replay was added to native requests.

Lifecycle review also reproduced an early native connection failure returning
without cancelling an unfinished upload. The common IPC error exit now cancels
its request reader, fixing the leak for every native HTTP/preparation/translation
operation. Vertex project validation also accepts numeric project strings in
both API-key and service-account connections rather than rejecting values that
the source executor can route.

Temporary probes cover Antigravity Gemini/Claude JSON/SSE, request shape, tools,
audio input/image output, signatures, usage, terminal limits, explicit errors,
invalid JSON, truncation and pre-dispatch rejection of unsupported history/media.
An eight-stream local-server probe verifies translator/HTTP pool isolation and
connection cleanup. Matching original Go executor/translator fixtures and the
existing package checks pass. These checks do not establish live account access
or completion of the remaining server orchestration gaps.

### Account replacement and bridge envelope review loop

An explicit account/provider change now retires the old native transport and its
idle workers/continuity cache. The default network function follows the active
transport, including SDK creation inside a state-change listener and subsequent
logout/reconnect. In-place token refresh keeps its existing transport lifecycle.

Account commit also clears the previous refresh-flight registry. A public-session
probe reproduced a new account's validation waiting on an old account's delayed
refresh and then receiving its cancellation result. The new account now validates
independently, and the late old result cannot overwrite the selected state.

Antigravity Interactions response validation was tightened after local probes:

- Prompt blocks now produce `content_filter` with HTTP 400 for JSON or an explicit
  failed SSE event. They no longer become retryable server errors or wait for EOF.
- A successful envelope with `error: null` is accepted.
- Outer errors take precedence over a nested response; numeric upstream error
  statuses are retained. A null response wrapper no longer discards valid root
  candidates.
- Empty/malformed candidate lists and invalid nested content/part collections
  cannot manufacture successful empty Interactions responses. Stream collection
  errors are explicit failures, not continuation requests.

Gemini/Antigravity SSE frames may contain an array of response envelopes, as the
original Antigravity translator supports. Chat conversion, nonstream collection,
Interactions translation and request accounting now process every row before
terminating. A usage-only final row in the same batch is retained.

A separate local crash probe reproduced eight dead HTTP helpers exhausting the
pool when their response bodies had not been read. Helper exit/error now releases
pool capacity immediately, independently of the abandoned reader. Live requests
still receive their own truncation errors; they are not silently replayed.

These are SDK response/ownership corrections, including safeguards beyond the
pinned translator's permissive empty-output behavior. They do not change provider
blocking decisions. Local probes verify native TCP cleanup on account replacement,
old-SDK dispatch rejection, listener-created SDKs, delayed refresh isolation,
logout/reconnect, blocked streams kept open by a fixture, null error fields and
malformed collections, batched completion/usage rows and recovery of pool capacity
after helper death. Existing package checks supplement these reproductions;
live provider accounts remain untested.

## Durable replay and managed execution (2026-10-20)

SDK Codex/xAI Chat/Responses execution now invokes the pinned original
`CodexWebsocketsExecutor` / `XAIWebsocketsExecutor` inside conversation-owned
sequential helpers. The original request preparation, socket store, stale-send
repair, response normalization and framing semantics run there. The wrapper
adds SDK HTTP/SSE framing and bounded helper ownership. Unsupported startup
upgrades can use the original HTTP executor; authentication/quota failures and
already-started streams do not trigger that fallback. Strict WebSocket mode
suppresses fallback. A terminal frame drains the IPC response before becoming
visible, so a caller stopping at completion cannot accidentally kill reuse.

Automatic SDK execution is separate from `openResponsesSocket()`, whose raw
`ws` contract is unchanged. Custom fetch continues to own HTTP execution.
Managed SDK calls count once per execution; executor-internal handshake and
send-repair attempts are not individual public counter entries.

`ConversationReplay` adds atomic local completed-turn storage outside worker
processes. It preserves supported public opaque reasoning/signature carriers,
restores missing state against an exact visible prefix, and expands locally
known previous-response/interaction IDs. Account/model/protocol/conversation
scoping, context and tool-schema checks prevent broad name/argument-only replay.
Tool data is canonicalized without stripping business fields. Existing supplied
reasoning wins. Cache bounds, expiry and errors are documented in the SDK guide.
No stream record is written without a protocol completion marker; Responses and
Interactions with an incomplete status are not committed.

This is a local file replay implementation, not a port of the distributed Go
conductor or every provider's internal replay/diagnostic cache. Rewritten tool
IDs, unknown remote transcripts, cross-protocol conversion of stored IDs and
durable server delegation graphs remain outside its guarantee.

Temporary checks exercise both providers' serial reuse, stale connection repair,
terminal-event iterator stop, strict/no-auth fallback rules, queued cancellation,
JSON/SSE reasoning persistence, a separate-process restart, context/tool/account/
conversation isolation, expiry, file permissions and incomplete-stream exclusion.
Existing package/demo checks and installed-package smoke checks complement these
fixtures. Live provider accounts remain unverified.

## Regression review of managed execution and durable replay (2026-10-20)

The same v8.0.23 pin was rechecked after enabling these features. Local before/after
reproductions found and corrected:

- An unread stream could keep a conversation queue locked after its helper died.
  IPC release/exit now releases that conversation independently of the abandoned
  response reader; buffered old output still ends with its own error.
- Tool-only Chat streams cached an empty string where SDK callers normally supply
  null content. Stream accumulation now preserves null until text arrives, so
  missing reasoning can be restored without duplicating the assistant/tool call.
- Native GenerateContent, Gemini/Vertex Interactions and Kimi Messages passthrough
  streams could wait for HTTP EOF after their protocol terminal event. Native
  stream wrappers terminate and cancel the reader at completion/error, including
  multiple Gemini candidates and batched events. This works with replay disabled.
- Kimi's saved device identity and xAI's saved subject/camel-case ID token now keep
  replay scope stable through opaque-token/refresh-token rotation. Scope still
  changes when the selected account identity changes.
- Per-request session headers now take the same precedence over the SDK default
  conversation ID in durable replay as in managed socket selection. Different
  header-selected threads cannot read each other's local response IDs.
- Replay requires native content/step blocks to finish before reconstructing a
  completed streamed message. Invalid tool argument JSON is not cached; legacy
  streamed function calls are retained. Effort/native generation configuration
  participates in context matching. Opaque tool data remains unchanged.

Pinned Go Kimi replay fixtures require completed blocks and preserve existing
thinking (`kimi_thinking_replay.go`). The local replay implementation follows that
completion/caller-ownership principle without inventing missing signed state.

Socket reuse is transport-specific. Claude uses the original cached HTTP transport
(`helps/utls_client.go:cachedClaudeCodeRoundTripper`), so completed reusable HTTP
connections can be pooled; cancellation/truncation can discard them. Antigravity
matches the default short connection mode from
`antigravity_executor.go:applyAntigravityPoolLimits`: idle pooling is disabled.
Neither provider has an outbound inference WebSocket executor in this pin.
Managed provider WebSockets are Codex/xAI only; AI Studio owns a browser relay.

Temporary probes cover protocol-terminal streams on Gemini, Vertex, Antigravity,
Gemini Interactions, Claude and both Kimi domains with replay enabled/disabled;
actual interrupted tool requests on ten HTTP adapters; managed tool disconnects;
all thirteen replay namespaces; token rotation; thread/account/tool/effort
isolation; malformed state exclusion; unread crashed-worker queues; and the
existing reuse/reconnect/fallback/cancellation checks. The common Gemini native
wrapper also serves AI Studio's native GenerateContent route; the owned-browser
relay remains covered by the existing package fixtures. Matching original Go
replay/transport fixtures supplement these checks. This does not establish live
account acceptance or guarantee that remote tools execute exactly once.

## Focused Gemini and Antigravity differential audit (2026-10-20)

A fresh capture-only oracle linked directly to the same v8.0.23 executor was
compared with outgoing requests from actual `ProviderSession` SDK calls. This
found differences that the existing broad regression suite did not detect:

- Antigravity native CountTokens missed a synthetic leading user turn.
- Ordinary Antigravity requests retained invalid thought signatures and differed
  in tool-response role/signature normalization.
- Antigravity did not rename generation `responseJsonSchema` to `responseSchema`.
- The shared Chat conversion discarded tool-call/result IDs before Antigravity
  preparation. Chat system/tool/audio serialization also differed from the pin.
- Chat and collected Gemini streams could accept EOF after only one completed
  candidate when two were requested. Native streams could stop on prompt feedback
  even when candidates were present and still generating.

Ordinary Antigravity native and Chat requests now run through the original
executor's full preparation pipeline, including CountTokens, rather than only
its schema cleaner. Gemini Chat and Chat token counting also use the original
source-format translator/executor. The helper strips its internal native `stream`
selector before translation; that selector is not a GenerateContent body field.
The upstream-selected streaming route is retained for nonstream collection, whose
candidate count now comes from the prepared request. Stream completion requires
all requested candidates; feedback accompanying candidates is not terminal.

Two deliberate SDK extensions remain: Chat `stop` maps to native stop sequences
(the pinned Chat translator omits it), and public signed-reasoning replay carriers
use the existing native conversion path. Antigravity IDs are preserved on that
path too. JSON and SSE round trips verified that restoring omitted signed state
keeps one function call and its matching result/ID. These extensions are not
represented as byte-for-byte upstream Chat parity.

Verification after the fixes:

- 30 differential Chat cases: Gemini/Antigravity, generate/stream/count, and
  text/audio/structured-output/tool-history/generation-settings inputs. Bodies,
  URLs and explicit headers match the oracle after normalizing random request/
  session IDs and fixture credentials; the existing stop extension is asserted.
- 12 native Gemini/Antigravity differential cases cover inline audio, count boundaries,
  invalid signatures, paired tools, schema carriers and Pro nonstream routing.
- 36 stream edge cases cover candidate truncation through both `n` and native
  `generationConfig.candidateCount`, multiple candidates, feedback
  with ongoing output, cancellation and terminal events without HTTP EOF.
- Four actual SDK JSON/SSE signed tool replay round trips; interrupted tool calls
  on ten HTTP adapters remain single-attempt and are not automatically repeated.
- Native terminal-without-EOF checks pass with replay enabled and disabled across
  Gemini, Antigravity, Gemini Interactions, Vertex, Claude and both Kimi domains.
- The original executor test selection `Test(Antigravity|Gemini)` passed 279 tests
  including subtests. Original `internal/translator/antigravity/...`,
  `internal/translator/gemini/...` and `internal/signature/...` passed 1,453 tests
  including subtests. These test the reference, not this package in isolation.

Temporary oracle/probes and logs are under `/tmp/ai-auth-google-oracle`,
`/tmp/ai-auth-native-probe/google-*`, and `/tmp/ai-auth-google-*-tests.*`.
These are local fixtures against the pinned version, not live provider/account
acceptance, latest upstream HEAD parity, or a guarantee against future changes.

## Remaining-provider differential audit (2026-10-20)

The same v8.0.23 reference was compared with actual SDK requests on Claude,
Codex, xAI, Kimi/Kimi AI, Meta and Vertex, and with decoded Devin protobufs.
This found remaining differences beyond the earlier Gemini/Antigravity review:

- Codex HTTP did not apply the original default image-tool preparation, schema
  normalization or all session/routing headers. HTTP generation/compact now uses
  the pinned executor's prepared bytes and headers. Managed WebSockets continue
  using the original WebSocket executor.
- xAI HTTP missed canonical input/argument/default handling, namespace folding,
  forced-tool normalization and compact field stripping. Request preparation and
  paired response translation now run the original executor. Restoring tool names
  requires the original request, not just a modified outbound body. As in Go,
  namespace names may remain folded on intermediate added events and are restored
  on completed tool items and terminal output.
- Claude Chat used a shared TypeScript conversion before Go preparation, losing
  source-specific metadata and tool declaration defaults. Ordinary Chat now goes
  directly through the original Chat translator. Existing public signed-thinking
  replay carriers retain their native conversion path, and tool aliases are
  restored on both paths.
- Meta Chat now uses original Chat-source preparation, including reasoning,
  summary and strict-tool defaults. Native Responses already matched the tested
  cases. Vertex Chat likewise uses its original Chat-source translator; Imagen
  remains on the separate predict adapter. Kimi native token counting now also
  uses original count preparation on both domains.
- Devin uses the original binary request builder, including canonical session/
  cascade fields and completion parameter encoding. Its Connect response decoder
  still belongs to this package. Random prompt IDs and installation fingerprints
  are compared by shape, not by literal random value.
- AI Studio now applies the pinned translation/thinking helpers and the original
  browser-specific normalization, including count boundary/field stripping,
  uppercase thinking enums and the legacy image aspect-ratio transformation.
  The small private normalization methods are retained with upstream attribution
  in the native helper. Authentication and HTTP transport remain browser-owned.

Codex auth import now derives a missing account ID from saved ID-token claims
with the original parser, for both HTTP and WebSockets. This preserves the
previous TypeScript HTTP account-routing behavior when importing older state.
HTTP conversation metadata follows the same caller-header precedence and SDK
conversation scope as managed sockets. These steps do not validate token claims
or establish live account acceptance.

The new HTTP bridge was regression-tested and corrected before completion:

- It dispatches through counted fetch, preserving request/error statistics and
  credential refresh ownership, and retains string JSON bodies for custom fetch.
- A bounded pre-read queue preserves already-received tool events while a
  translator starts. Network failure cannot discard those events and make an
  interrupted tool generation look like an untouched request.
- Explicit provider errors retain their status-bearing error event; the pinned
  request-scoped Codex premature-close error stays a recoverable interruption.
- Native Responses ends at its terminal event without waiting for HTTP EOF,
  including xAI. Cancellation kills the translator and releases its upstream
  reader. Each response translator owns a separate helper, avoiding pool upload/
  download deadlocks. This adds a helper startup cost per HTTP generation.
- Generation uses the original streaming preparation/translation pipeline even
  for nonstream callers, then collects a terminal result locally. Explicit
  compact calls retain JSON. xAI compaction triggers retain the compact JSON
  response for original capsule translation instead of treating it as generation
  SSE; the SDK can collect that stream for nonstream callers too.

The checked matrix includes 60 native Responses body comparisons, 30 Chat body
comparisons on Codex/xAI/Meta/Kimi/Kimi AI, 12 Claude/Vertex Chat comparisons,
16 AI Studio cases compared directly with the reference's private method, compact
and count checks, and decoded Devin request fields. Additional probes cover HTTP
terminal events without EOF, explicit errors, cancellation, interrupted tools,
namespace restoration, account routing on HTTP/WebSockets, durable Codex/xAI
reasoning across a new SDK session, and WebSocket reuse/reconnect/serialization/
upgrade fallback and queued cancellation. Replay storage/protocol fixtures cover
all provider namespaces, incomplete-record exclusion and context/account/tool
isolation.

Generic OpenAI-compatible requests remain intentional native passthrough,
including provider-specific fields and binary/multipart input; they do not copy
all configurable Go-server protocol routing. Owned AI Studio browser relay tests
cover fixed routes, origin/authentication checks, cancellation and listener
cleanup. Media, OAuth/device refresh, discovery and quota remain covered by the
existing provider suites. A local fixture comparison cannot certify production
credentials, remote tool side effects, or latest upstream HEAD. Server-only
limitations remain listed in `server-feature-gaps.md`.

Temporary probes/logs are under `/tmp/ai-auth-native-probe`,
`/tmp/ai-auth-other-oracle`, `/tmp/ai-auth-studio-oracle.json`, and
`/tmp/ai-auth-other-*-tests.*`. No provider accounts are used by these checks.

## Stream and replay regression review (2026-10-20)

The follow-up review retains CLIProxyAPI v8.0.23 as the comparison reference.
The SDK bridge has these additional completion and replay checks:

- Codex/xAI HTTP generation accepts a JSON fallback only with an output array,
  status `completed` or `incomplete`, and no error. Failed, cancelled, queued,
  in-progress and missing-status results return an error rather than a synthetic
  completed stream event.
- The HTTP translator preserves the original upstream reader exception after
  draining buffered events. Decoder failures remain decoder failures; actual
  connection interruptions remain eligible for the configured safe text retries.
- Responses recovery tracks provider-issued item completion separately from the
  optional item status field. Interrupted reasoning closes as `incomplete` and
  loses its unfinished encrypted payload. It is excluded from durable replay;
  provider-completed reasoning retains its opaque state. Recovered text and the
  final response ID remain available for subsequent local replay.
- Responses replay excludes malformed function-call arguments, duplicate call IDs
  and unfinished output items. These checks apply to the shared replay layer for
  every provider using the Responses API, for JSON and SSE results.

The repeated fixture comparisons cover the existing native Responses, Chat,
Gemini/Antigravity, Claude/Vertex, AI Studio and Devin request matrices. Lifecycle
probes cover terminal events without network EOF, native helper failure, queued
cancellation, managed WebSocket reuse/reconnect/fallback, actual text connection
resets, decoder failures, and interrupted tool output with and without tool
declarations. Signed-reasoning probes cover restart, exact context/account/tool
isolation, completed reasoning retention and incomplete-state exclusion.

Permanent regression cases are in `test/replay-recovery.test.ts`. Review logs use
the `/tmp/ai-auth-regression-*` prefix. These are local fixture and package checks;
live provider accounts and newer upstream revisions remain unverified.

## Historical upstream comparison (2026-10-20)

Latest release and `main` were checked directly against GitHub: **v8.0.36**, commit
`20c9095cac089c6a8e40554debe4dd8a19d4c14f`. The native module pinned that release at the time.
This section and its check counts are historical; the current pin is recorded above.

The upgrade includes the original executors' current request preparation,
signature validation/replay, namespace and tool transforms, managed WebSocket
stores, reconnect handling and transport constructors. Additional adapter fixes:

- Antigravity uses the current Hub fallback version/format and daily
  `loadCodeAssist` endpoint. Its copied schema-cleaning helper uses the current
  Claude parameter-union cleaner without flattening response schemas or Gemini
  tool unions. Original request preparation also drops trailing thought-only
  turns where required by the current Antigravity/Vertex executors.
- Claude continuity import uses the updated session-date contract. Native
  Responses preparation and paired response translation now run the original
  Claude executor, including server-tool responses, refusal/incomplete results,
  pause-turn `end_turn:false` and context-window errors. Nonstream SDK requests
  follow the executor's own upstream streaming choice. Older SDK-specific
  reasoning/compaction capsules retain their compatibility path. The Chat
  converter also maps refusal/sensitive stops and context-window errors, and
  retains `tool_calls` for nonstream tool output. The original missing
  `message_stop` truncation remains eligible for safe text continuation; explicit
  provider errors and interrupted tools are not regenerated.
- Kimi and Kimi AI compaction triggers run the original summary/capsule pipeline.
  They send one nonstream summary request and translate the result through the
  original executor. Direct `/responses/compact` remains unsupported upstream;
  compaction triggers are the supported route.
- Vertex partner resource names route through `endpoints/openapi` using the
  original OpenAI-compatible preparation and response translator. Service-account
  tokens and regional/global project paths are retained. Official Vertex OpenAPI
  generation requires a service account, matching the upstream rejection of API
  keys for this route. Gemini and Imagen keep their existing routes.
- OpenAI-compatible requests preserve a caller User-Agent, falling back to the
  original default when absent. xAI's current forwarding/default rules and web
  search option stripping come directly from the updated executor.
- Parallel tool calls without indexes remain separate by call ID and stream
  position in the shared Responses converter and Chat replay accumulator. Flat
  OpenAI reasoning-token usage is retained during conversion.
- Static Claude, Meta and Vertex catalogs include the current additions/removal.
  Gemini, Antigravity and AI Studio retain their existing discovery mechanisms.
  Native build metadata uses this package's version consistently across Kimi
  request paths; it does not report the native module's development placeholder.

AI Studio's copied request-normalization methods were unchanged in the upstream
diff; its browser-owned transport remains separate. Devin's request builder is
still original Go; new account-pool quota scheduling remains a conductor feature.
The existing server-level limitations, including distributed auth/watchers,
SIWC account binding, native-tool catalog selection and configurable pool policy,
remain described in `server-feature-gaps.md`. Vertex automatic partner routing is
supported; Go's explicit OpenAPI configuration overrides are not exposed as SDK
connection options.

Verification uses a separately built latest-release request oracle, the existing
provider comparison matrices, new SDK fixtures in `test/latest-upstream.test.ts`,
and the upstream provider/translator/signature/transport tests. The latter passed
7,257 cases/subtests across 36 packages with no failures. Latest-version evidence uses
`/tmp/ai-auth-latest-*` and `/tmp/ai-auth-native-probe/latest-*.mjs`. Live accounts,
other operating systems' runtime behavior and commits after this snapshot are
not certified by these fixture checks.

## Current upstream and quota comparison (2026-10-22)

The native dependency is now CLIProxyAPI **v8.0.39**
(`ceb045a129d43f805e93a5e4aef3a59b108f34f7`). This brings the current original
request/response translators and managed Codex/xAI executors into the helper.
The intentional Codex OAuth `0.163.0` override remains. AI Studio's copied
normalization methods were unchanged between v8.0.36 and v8.0.39.

Upstream changes include Antigravity streamed tool indices and reasoning replay
context handling, Claude stop-reason behavior, Gemini terminal-disconnect
handling, and Codex duplex response settings. A dependency upgrade only applies
where the helper actually executes that upstream path: capture-only preparation
does not inherit the server conductor or its end-to-end reasoning ledger. SDK
conversation replay still requires separate integration checks.

Quota parsing follows management-center commit
`714de0760a3ce86094b178fb46f834d34bc4a2a5`, especially
`src/features/quota/providers/`, `src/utils/quota/builders.ts`, and
`src/utils/quota/constants.ts`:

- Antigravity consumes `retrieveUserQuotaSummary` groups and buckets. It retains
  bucket IDs, group labels/descriptions, periods, reset times and zero remaining
  fractions. An empty usable result can fall through to the next endpoint.
  `fetchAvailableModels.quotaInfo` no longer creates additional windows. The
  number of limits follows returned groups, including new groups such as Argon.
- Claude subscription windows are selected from the known plan keys, with scoped
  Fable usage handled separately. Dollar budgets and enabled extra usage go to
  `balances`, avoiding duplicate rolling-limit entries.
- Codex subscription limits retain their feature scope and reported duration.
  Credits go to `balances`, including unlimited status where reported.
- xAI weekly quota stays in `windows`, raw period labels are retained, product
  usage shares go to `usageBreakdown`, and monthly/on-demand/prepaid monetary
  values go to `balances`. Partial billing failures are exposed as `warnings`.
- Kimi/Kimi AI, Meta and Devin continue to use their own quota contracts. Gemini
  API-key, Vertex, AI Studio and generic OpenAI-compatible connections still
  report unsupported where no account quota adapter exists.

The additive public metadata and arrays are described in [the SDK guide](sdk.md).
Moving financial/product rows out of `windows` is an intentional correction:
consumers must render the appropriate arrays rather than interpreting every row
as an independent rate limit. Quota reads have a 60-second total deadline,
including their authentication wait; JSON quota attempts have 15-second bounds.

The native transport also decodes Claude OAuth's `compress` response encoding
using the same standard-library LZW mode as upstream. Multiple `Content-Encoding`
header lines are combined in decode order, and decoder cleanup covers failures
during setup of a later encoding. This allows the OAuth adapter to advertise the
upstream encoding list without promising an unsupported decoder.

Host native compilation, its compression regression cases, and selected upstream
Antigravity/Gemini/Claude/Codex executor regression tests passed during this round.
All six native targets built successfully; cross-compilation does not establish
runtime behavior on each operating system. Earlier 7,257-case counts above belong
to the v8.0.36 audit.

After the initial expired-credential requests returned 401, a normal guarded
refresh enabled a controlled live Antigravity comparison. With the same account,
project, endpoint and body, the old CLI quota identity returned two Claude/GPT
buckets; Hub 2.23.0 returned five buckets across Gemini, Claude/GPT and Argon.
The compiled package's `getQuota()` then returned those five windows using one
summary request and no model-catalog request. This proves the missing-group
cause and fix for the tested session. Its identity was not independently matched
to the screenshot; the screenshot's exact percentages are not claimed.

An additional differential runner executed original pinned management builders
and current package adapters on 23 comparisons, including malformed, empty,
financial and dynamic-group cases. All passed with no unexpected differences.
The package deliberately rejects nonpositive numeric reset timestamps instead of
reproducing JavaScript's calendar coercion of the string `"0"`. Full-package,
demo and artifact verification are recorded in the execution plan. Other providers'
account access and entitlements remain outside these local fixture results.
