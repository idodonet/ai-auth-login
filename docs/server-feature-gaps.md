# CLIProxyAPI server features and remaining SDK gaps

Compared with CLIProxyAPI v8.0.36, commit
`20c9095cac089c6a8e40554debe4dd8a19d4c14f`, on 2026-10-20.
This was the latest release and main revision when checked on 2026-10-20.
Paths below refer to that source checkout. The package embeds selected executor
preparation and transport code; it does not run the server's conductor.

## Important server capabilities not implemented by this SDK

| Capability                                        | Practical difference                                                                                                                                                                                                                                                                                           | Upstream source                                                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Credential pools and selection                    | One `ProviderSession` selects one account. There is no round-robin, weighted/fill-first selection, priority policy, parent/subagent account affinity, or automatic switch to another account.                                                                                                                  | `sdk/cliproxy/auth/selector.go`, `conductor_selection.go`, `scheduler.go`; `config.example.yaml:routing`                                |
| Failure classification, retry rounds and cooldown | The SDK refreshes a rejected credential once and has three text-continuation retries by default. This is not Go's credential retry rounds, model/account cooldown, quota reset scheduling, or persisted cooling state. An exhausted account can still return an error even when another account could succeed. | `sdk/cliproxy/auth/conductor_execution.go`, `conductor_stream.go`, `conductor_cooldown.go`, `internal/store/postgres_cooldown_store.go` |
| Credit fallback                                   | Reading quota/credit balances does not enable Go's policy to select credit-eligible credentials or opt into Antigravity credits. No spending policy is silently enabled.                                                                                                                                       | `sdk/cliproxy/auth/antigravity_credits.go`, `conductor_selection.go`, `internal/runtime/executor/antigravity_executor_credits.go`       |
| Stream bootstrap failover                         | A bounded pre-output buffer can let Go detect an overload hidden inside HTTP 200 before committing downstream headers, then try another credential. SDK continuation of partial text is a different operation and cannot provide this guarantee. The extended bootstrap policy is optional upstream.           | `config.example.yaml:compatibility.codex.stream-bootstrap-buffering`, `sdk/cliproxy/auth/conductor_stream.go`                           |
| Central auth/config lifecycle                     | State export/import and request-time refresh are implemented. There is no server auth-directory watcher, configuration reload, centrally scheduled pool refresh, or distributed credential coordination.                                                                                                       | `internal/watcher/`, `sdk/cliproxy/auth/conductor_refresh.go`, `conductor_persistence.go`                                               |
| Storage backends                                  | Application-owned state persistence is required. Go's PostgreSQL, Git and object-store integrations are not exposed by this package.                                                                                                                                                                           | `internal/store/postgresstore.go`, `gitstore.go`, `objectstore.go`                                                                      |
| Management and observability                      | There is no management HTTP API/control panel, administrative auth-file/config editing, server-wide usage accounting, or request log administration. Package usage is not a replacement for the server's accounting system.                                                                                    | `internal/api/server_management*.go`, `internal/api/handlers/management/`, `sdk/cliproxy/usage/`                                        |
| Dynamic policy and extensions                     | Model aliases/prefix routing/filtering, arbitrary payload rules, per-credential/request proxies, optional tool bridges and Go plugins are not a general SDK configuration surface. Environment proxies and the documented SDK endpoints are supported.                                                         | `config.example.yaml`, `internal/runtime/executor/helps/payload_helpers.go`, `sdk/cliproxy/service_plugins.go`, `internal/pluginstore/` |

Managed Codex/xAI SDK socket execution and local durable completed-turn replay
are now implemented; see [the SDK guide](sdk.md#durable-conversation-and-reasoning-replay).
For a single-account application the remaining major difference is the Go
conductor's account selection, failure/cooldown and distributed execution policy.
Management UI and storage backends matter chiefly when deploying a shared proxy.
These require explicit architecture/API work; request-header corrections cannot
supply them. Reconnecting does not by itself establish an exact generation resume
point, and replaying a tool operation can execute it twice.

## Provider protocol gaps, not just server administration

- Antigravity's native Interactions protocol bridge is implemented for full
  input histories and locally persisted `previous_interaction_id` continuation.
  Stored/background jobs and agent execution remain unsupported. Gemini Interactions
  and Vertex's optional API-key/service-account native Interactions route use
  their actual remote Interactions backends; their storage behavior is distinct.
- Provider-specific managed replay and advanced tool bridges are broader upstream
  than the SDK's ordinary Chat/Responses conversion. Local replay recovers missing
  signed state only for an exact visible context and matching account/model/scope.
  It does not reconstruct rewritten tool IDs, unknown remote history, or every
  internal Go diagnostic and delegation record. Raw `openResponsesSocket()` is
  still a caller-managed API; automatic execution is provided by the SDK path.
- Gemini `parallel_tool_calls:false`, Interactions strict schemas, and unresolved
  uploaded `file_id` references remain explicit translated-input limitations.
- Stateful Responses retrieval/deletion/background jobs and Realtime audio are
  not promised by this package. These should not automatically be described as
  features the Go reference supports either; a raw proxy route is not proof.
- Model catalogs are snapshots except where discovery is live. Go's remote
  catalog updates and server model filtering are not reproduced by static lists.
  The embedded Claude, Kimi, Meta, Vertex and Devin model IDs match this pin;
  xAI also advertises the video models used by the implemented video endpoints.

The exposed providers cover the executor families registered in
`sdk/cliproxy/service_executors.go`. A historical catalog key alone does not
establish an additional registered provider or supported login flow.

## What this audit verified

The follow-up fixes and per-provider evidence are in
[request parity](request-parity.md#latest-upstream-comparison-2026-10-20).
Existing package/demo fixtures, matching upstream Go fixtures, and temporary local
payload/stream probes establish those specific behaviors. They do not establish
live account access, every optional configuration branch, absence of all bugs,
or provider permission to use a subscription through this application.
