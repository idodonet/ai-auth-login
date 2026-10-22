# Compatibility and verification

Reference: CLIProxyAPI v8.0.39, [upstream source](https://github.com/router-for-me/CLIProxyAPI) commit
`ceb045a129d43f805e93a5e4aef3a59b108f34f7` (latest release checked 2026-10-22).
The TypeScript SDK uses a bundled native helper for pinned upstream transports,
Claude, Kimi, Meta, Gemini and Vertex request preparation and Antigravity schema cleanup. It does not launch
the Go HTTP server or load Go plugins. Model catalog availability does not guarantee
that a given account can use every listed model.
The [request parity audit](request-parity.md) records the compared source paths,
implemented corrections, and scope and verification limits.
The [server feature gap report](server-feature-gaps.md) distinguishes remaining
provider protocol gaps from multi-account server features.

| Provider                     | Connection                       | Model discovery                      | SDK routes                                                   | Numeric quota |
| ---------------------------- | -------------------------------- | ------------------------------------ | ------------------------------------------------------------ | ------------- |
| Codex                        | Callback, device, API key        | Plan catalog (OAuth); live (API key) | Chat, Responses/compact/WebSocket, image generation/edits    | Implemented   |
| Claude                       | Callback, API key                | Catalog                              | Chat, Responses/compact, native Messages/count               | OAuth         |
| Antigravity                  | Callback                         | Live                                 | Chat, Responses/compact, GenerateContent/Interactions bridge | Implemented   |
| Kimi / Kimi AI               | Device, API key                  | Catalog                              | Chat, Responses, native Messages/count                       | Implemented   |
| xAI                          | Device, API key                  | Catalog                              | Chat, Responses/compact/WebSocket, speech, images, videos    | OAuth billing |
| Devin                        | Browser/manual callback, API key | Catalog                              | Chat, Responses                                              | Implemented   |
| Meta                         | Device, API key                  | Catalog                              | Chat, Responses                                              | Device login  |
| Gemini / Gemini Interactions | API key                          | Live                                 | Chat, Responses, native GenerateContent/Interactions         | Unsupported   |
| Vertex                       | Service account, API key         | Catalog                              | Chat, Responses, native GenerateContent/Interactions         | Unsupported   |
| AI Studio                    | Owned browser WebSocket relay    | Live                                 | Chat, Responses, native GenerateContent                      | Unsupported   |
| OpenAI-compatible            | API key and base URL             | Live                                 | Native HTTP passthrough                                      | Unsupported   |

All rows expose `models`. Responses on non-Responses providers use protocol
translation, not native OpenAI server-side storage. The generic adapter passes
through any SDK HTTP route; the upstream server determines actual support.
A descriptor is a route capability, not a claim that every operation within that
SDK namespace is implemented.

## Boundaries

Translated providers target text generation, streaming, tools, and the supported
multimodal fields, including embedded files, audio, video, and image content.
Generated images are mapped to Responses `image_generation_call` output items
where the provider produces image results. Normal reasoning streaming and Chat/Responses signed-thinking replay are covered
by local checks, including Gemini tool thought signatures and opaque native
OpenAI reasoning items. Translated Responses preserve native thinking blocks in
package continuation capsules; replay summaries alone never manufactures signed
thinking. Claude adaptive effort follows the referenced model catalog; older
models retain budget-based thinking.
Anthropic `json_object` uses a prompt instruction without a native JSON
guarantee; JSON-schema output is native. Gemini strict tools use VALIDATED
mode; embedded audio, file, and video content are supported. Gemini
`parallel_tool_calls: false`, Interactions strict tool schemas, and unresolved
`file_id` inputs remain explicit translation gaps. Stateful Responses retrieval/deletion, background jobs,
Realtime audio sessions, fine-tuning, file/vector-store management,
batches, and other media operations are not inferred from a Chat or Responses
capability. Unsupported translated routes fail explicitly rather than silently
calling an unrelated endpoint. Codex image generation/edits, xAI image
generation/edits and video creation/retrieval/download, and generic native HTTP
passthrough are separate implemented paths. xAI also accepts native video
extension/edit routes; these are provider-specific HTTP operations rather than
a guarantee that every OpenAI video operation is available.

`countTokens()` is implemented for every built-in provider. Claude/Kimi use the
native Messages token-count endpoint; Gemini/Interactions, Vertex, Antigravity
and AI Studio use native Gemini counting. Codex, xAI, Meta, Devin and generic
OpenAI-compatible connections use an explicitly marked local BPE estimate.
Estimates exclude media tokens and protocol overhead. The default Gemini,
Gemini Interactions and Vertex
preparation follows the pinned executor's count request: it removes tools,
generation configuration and safety settings and preserves system instructions.
It therefore does not promise to count tool-definition overhead. The browser
relay retains its GenerateContent count envelope handling.

Native provider routes preserve provider JSON: Claude/Kimi Messages and
Messages/count_tokens; Gemini, Vertex, Antigravity and AI Studio
GenerateContent/StreamGenerateContent/CountTokens; Gemini Interactions uses
`/v1beta/interactions`. These native entry points are provider-specific, not a
universal conversion of every native protocol into every other provider.
Vertex native Interactions is opt-in with `interactions: true` when connecting;
it accepts `/v1/interactions` and `/v1beta1/interactions`, and is separate from
ordinary Chat/Responses routing. Native Interactions input IDs are normalized
by the original pinned Gemini/Vertex executors.
Antigravity now accepts native Interactions at the same paths through a pinned
Go translation bridge to GenerateContent. It supports full input history and locally persisted ID-only restoration.
Stored/background jobs and agent execution remain unsupported.

Claude/Antigravity compact summarizes history into a CPA-compatible continuation
capsule; it preserves tool history and prevents the summary turn from calling
tools. It can lose detail as any summary can. Its fixed CPA encryption key is
wire encoding, not a confidentiality or authorization boundary. Explicit compact
is non-stream; a Responses `compaction_trigger` can return streamed completion
events. Codex/xAI compact uses native upstream request preparation. xAI speech maps SDK
voices/formats to native TTS and preserves binary audio. Both xAI compact and
speech use the official API, including OAuth connections.

`openResponsesSocket()` connects native Responses events for Codex/xAI. The
session owns cancellation and closes sockets on logout, account replacement and
close. This raw API does not implement Realtime audio or automatic replay.
SDK Chat/Responses requests separately use managed Codex/xAI socket reuse,
stale-connection repair and safe startup HTTP fallback by default with the native
transport. Completed conversation/reasoning state is persisted locally; see the
[SDK guide](sdk.md#durable-conversation-and-reasoning-replay).
The upstream connection uses the pinned Go/Gorilla dialer policy for TLS, proxies,
compression and control frames. Node `ws` is the public object over private stdio.
Callers supply native `response.create` payloads and handle WebSocket events.
Only Codex and xAI have outbound provider WebSockets in the pinned executor set;
AI Studio retains its separate owned-browser relay.

Quota endpoints and payloads were compared with
[CLI Proxy's management center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center/tree/714de0760a3ce86094b178fb46f834d34bc4a2a5/src/features/quota/providers).
Antigravity uses `retrieveUserQuotaSummary` with its project and fixed endpoint
fallbacks, preserving one window per reported bucket and its group metadata.
It does not expand model-catalog `quotaInfo` into independent limits. Claude OAuth uses `/api/oauth/usage`. xAI OAuth reads weekly and monthly
CLI billing, including product usage and on-demand/prepaid balances. Kimi uses
the appropriate `.com` or `.ai` coding `/v1/usages`; Meta device login reads
`subs_usage` using its DCA token. Codex reads WHAM usage and credit balance;
Devin reads its native status response.

`supported` depends on credentials as well as the provider. Codex, Claude, xAI
API keys and Meta without a DCA token lack these subscription quota endpoints.
Unknown values remain `null`, and exhausted quota remains zero. `windows` holds
subscription limits. `balances` holds credit balances and spending budgets with
explicit `credits`, `usd-cents`, or `usd` units. `usageBreakdown` holds product
usage shares; they are not separate remaining quotas. `warnings` identifies
partial source failures when usable results remain. Quota checks do not run inference.
Each `getQuota()` call is bounded to 60 seconds including authentication wait;
individual JSON quota requests are bounded to 15 seconds. xAI's paid-key
health probe in the reference is a chat request, not a numeric quota report.
Gemini API-key, Vertex, and AI Studio account quota adapters are absent from
the reference; Gemini models through Antigravity use Antigravity quota.
Provider descriptors advertise available quota implementations, not access
for every credential type. These endpoints were fixture-tested; live quota
access still depends on provider/account permissions.

AI Studio needs a browser signed into AI Studio and an owned loopback WebSocket
listener. Its browser helper performs requests in that browser context. Browser
cookies never become exported package state. A restored relay state requires
starting/reconnecting the relay and browser; state alone is not a persistent
Google browser login.

SDK text streaming has automatic recovery for unexpectedly interrupted Chat and
Responses bodies, shared by all provider adapters. It makes at most three additional
continuation requests by default. Tool/structured/media output, explicit errors,
normal token-limit stops, native HTTP routes and WebSockets are excluded. Recovery
is a new generation with partial-answer context, not exact transport resumption;
wording may repeat or change. See [stream recovery](sdk.md#automatic-stream-recovery).

## Evidence levels

Local checks cover typed declarations, fixture-based auth and protocol behavior,
stream framing/cancellation, isolated SDK credentials, lifecycle cleanup, and
local relay/native passthrough behavior. Live provider authentication, live quota
availability, current provider policy and browser CORS behavior require real
accounts and are not established by those checks. Neither an npm tarball nor a
passing fixture test constitutes production acceptance.

The package is prepared for local installation and review. It is not published
by this work. Provider endpoints and catalogs may evolve independently of this
public API and should be checked when updating the pinned upstream reference.

## Authentication validation

`checkAuth()` refreshes credentials and uses provider checks where implemented.
Vertex and Meta API-key checks currently validate configuration structurally;
they do not prove that the remote service accepts the key. Service-account
validation/token exchange also does not prove project-level model permissions.
Only a successful live model request establishes that account's access.
