# Restore provider quota semantics and Antigravity groups

Status: completed, 2026-10-22 19:02Z. The user authorized fixes, repeated review, tests, and parallel agents. Confirmed findings are fixed and all final verification gates passed. The consuming Astro app has not been updated; the package artifact is local and unpublished.

## Purpose / Big Picture

An account's quota display must show the independent limits reported by its provider. A model catalog entry, usage breakdown, credit balance, and quota window are different things. The package currently mixes them, which makes Antigravity show many rows and creates misleading rows for other providers.

After this work, Antigravity will preserve Google's quota groups and their individual buckets. A bucket is one limit over a stated period, such as a group's weekly limit. The number of rows will follow the response rather than a fixed model list or a fixed count of two/four. The user's screenshot has five buckets: Gemini weekly and five-hour, Claude/GPT weekly and five-hour, and a separate Gemini 4 Argon weekly bucket.

The initial scope was the complete quota path: public session operation, authentication context, provider requests, response interpretation, native transport selection, demo rendering, and the consuming Astro component. The user subsequently expanded the active goal to all providers, generation, streaming, reasoning replay, WebSocket and transport/lifecycle regressions. Dedicated agents are auditing those areas; completion still requires evidence for each area, not a blanket guarantee of zero bugs.

## Progress

- [x] (2026-10-22 18:25Z) Trace all 13 registered provider IDs and the shared session, quota, transport, demo, and Astro paths.
- [x] (2026-10-22 18:25Z) Compare with CLIProxyAPI release v8.0.39 and management-center commit 714de0760a3ce86094b178fb46f834d34bc4a2a5; identify confirmed differences separately from hypotheses.
- [x] (2026-10-22 18:25Z) Attempt a controlled Antigravity user-agent comparison with the same saved local session/project. All three requests returned 401; this does not establish which request would return Gemini groups.
- [x] (2026-10-22 18:30Z) Record findings, implementation order, validation criteria, and recovery boundaries in this plan.
- [x] (2026-10-22 18:49Z) Refresh the single saved development connection with a concurrency guard and reproduce missing groups by changing only User-Agent: old CLI profile returns two buckets; current Hub profiles return five. Same account/project within the experiment; screenshot identity remains uncorrelated.
- [x] (2026-10-22 19:02Z) Correct Antigravity summary requests, parsing, fallback, and public grouping metadata; live adapter returns five windows from one summary request.
- [x] (2026-10-22 19:02Z) Correct the confirmed Claude/xAI interpretation defects and Codex/Kimi/Meta/Devin parity gaps described below.
- [x] (2026-10-22 19:02Z) Update demo presentation and quota documentation without claiming broader upstream parity.
- [x] (2026-10-22 19:02Z) Complete differential fixtures, lifecycle/native integration, all-provider review, package verification and live Antigravity same-session A/B comparison. Screenshot identity and other providers' live entitlements remain unverified.

## Surprises & Discoveries

The following findings describe the initial investigation snapshot. See the execution log and outcome for their subsequent fixes and successful live comparison.

### Confirmed: the previous Antigravity fix created the extra rows

In `/Users/ido/Documents/code/ai-auth-login/src/providers/antigravity/index.ts`, `getQuota()` first parses `retrieveUserQuotaSummary`, then always calls `fetchAvailableModels` and appends one `Reported model quota` window for every model with `quotaInfo`. It also treats a successful catalog response as quota success when all summary requests fail. This is the source of the inflated row count; the consuming application simply renders the supplied array.

The current upstream management center does not do this. Its Antigravity quota operation calls the summary endpoints and builds groups from `groups[].buckets[]`. Model availability does not prove independent quota ownership. Matching percentages/reset times are also insufficient evidence for merging unrelated buckets.

The existing changes in `/Users/ido/Documents/code/ai-auth-login/test/providers/antigravity.test.ts` and `/Users/ido/Documents/code/ai-auth-login/test/providers/quota.test.ts` explicitly expect catalog supplementation. Passing those tests validated the chosen implementation, not the intended upstream semantics. Replace that expectation during implementation.

### Confirmed: quota-specific client versions are stale

Antigravity quota still overrides the user agent with `antigravity/cli/1.0.13 (aidev_client; os_type=darwin; arch=arm64)`. The freshly retrieved management source uses `antigravity/hub/2.23.0 darwin/arm64`. The current Go server and this package's generation helper use a Hub 2.24.0 fallback with a different, longer format. These are three distinct request policies; do not describe them as identical.

xAI quota still sends pager/shell and client-version `0.2.91`, while the current management source uses `1.0.46`, also the package's current generation fallback.

These quota versions were deliberately copied from an older management-center snapshot. `/Users/ido/Documents/code/ai-auth-login/docs/request-parity.md` even documents retaining them. They have since drifted. Updating the Go dependency alone will not update these TypeScript quota requests.

The newer Antigravity version might affect missing groups, but this is not yet proven. Three requests with the same saved credential and project, changing only the user agent, all returned HTTP 401. That demonstrates a rejected credential, not a parser or version outcome. The selected saved connection has not been correlated with the account shown in the screenshot. Do not claim the screenshot's live values have been reproduced.

### Confirmed: additional Antigravity parser/fallback differences

- We stop on the first response containing a `groups` array, even if it yields no usable buckets. Upstream continues through the fallback endpoints until usable groups exist.
- We discard bucket IDs, group descriptions, and bucket descriptions; upstream preserves them. Concatenated display names do not provide stable identity.
- Upstream supports numeric fractions and percentage strings such as `"100%"`; our `number()` parser rejects the latter. This can omit buckets, but has not been established as the cause for this account.
- Upstream trims and lowercases period names when deriving duration; our duration lookup is exact-case only.
- Upstream returns a successful empty result when endpoints succeed but provide no usable groups, and distinguishes that from all requests failing. Our fallback result does not consistently preserve that distinction.

### Quota comparison across the provider registry

| Provider IDs / credentials      | Current implementation and reference                                            | Finding and planned action                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `antigravity`, OAuth            | Summary plus model-catalog supplementation versus upstream summary groups only  | Confirmed inflated rows, stale quota user agent, parsing and fallback differences. Fix first. Missing Gemini summary groups still need valid same-account evidence.                                                                                                                                                                                                                                                                                                                   |
| `claude`, OAuth                 | `/api/oauth/usage`; generic iteration over every top-level object               | Confirmed: `extra_usage` with `utilization` is emitted as a plan window and then again as `extra-usage` when enabled. Disabled extra usage can still appear through the generic loop. Upstream explicitly selects plan-window keys, handles scoped `limits`, and separates dollar balances. Implement those distinctions, including `iguana_necktie` when it is a credit pool rather than a weekly model limit.                                                                       |
| `codex`, OAuth                  | WHAM usage, ordinary/code-review/additional limits and credit balance           | Core sources exist. Missing supported camelCase/numeric-string normalization, `allowed`/`limit_reached` fallback, monthly-window labeling, and separate credit semantics. Additional limit names and `code-review` are currently stored in the `model` field although they are scopes, not necessarily model IDs. Preserve scope explicitly. Reset-credit inventory and subscription enrichment exist upstream but are separate features, not extra quota windows.                    |
| `xai`, OAuth                    | Weekly and monthly CLI billing requests                                         | Confirmed: product usage percentages become independent remaining-quota windows, whereas upstream exposes them as usage breakdown. We also emit placeholder weekly/monthly rows for empty configs; upstream validates meaningful data. Update quota versions and keep the weekly period's percentage and dates together. Distinguish monthly budgets, on-demand amounts, and prepaid balance. Preserve the provider's raw `USAGE_PERIOD_TYPE_WEEKLY` string as requested by the user. |
| `kimi`, `kimi-ai`               | Correct `.com`/`.ai` coding usage endpoint; limits, summary, monthly ratio      | Upstream also includes limits plus summary plus monthly usage, so that combination alone is not a duplication bug. Our unconditional row mapping includes empty details that upstream skips, and omits some title/period-label normalization. Align recognized data and reset handling; do not merge rows merely because values match.                                                                                                                                                |
| `meta`, DCA token               | `/muse-code/key`, `subs_usage.window` and `subs_usage.weekly`                   | Core request and two nullable windows match upstream. A valid response without `subs_usage` is explicitly an unknown observation upstream, not necessarily a bug. Our reset parser accepts zero/negative times that upstream rejects. Preserve unknown values and positive reset validation; subscription metadata is optional enrichment. Never retain the response's API key or unrelated fields.                                                                                   |
| `devin`, session token          | Binary Connect-RPC `GetUserStatus`, fields for daily/weekly remaining and reset | Binary request, headers, and metadata correspond to the Go auth implementation; management UI uses the JSON form of the same endpoint. Do not replace a valid binary path just to resemble UI code. Upstream UI rejects a response with no quota observation; our adapter returns two all-unknown windows. Align empty-observation handling and verify equivalent binary/JSON semantics.                                                                                              |
| `gemini`, `gemini-interactions` | API-key adapters, quota unsupported                                             | These are not Gemini CLI OAuth. Do not reuse Antigravity account quotas for a Gemini API key. No equivalent numeric quota adapter for these credential types was found in the inspected management reference.                                                                                                                                                                                                                                                                         |
| `vertex`                        | API key/service account, quota unsupported                                      | No equivalent account-window source established by this audit. Keep explicit unsupported status. Cloud project service quotas are a separate API and permission model.                                                                                                                                                                                                                                                                                                                |
| `aistudio`                      | Browser relay, quota unsupported                                                | No equivalent numeric quota adapter found in the inspected reference. Do not infer remaining quota from model discovery.                                                                                                                                                                                                                                                                                                                                                              |
| `openai-compatibility`          | Arbitrary compatible endpoint, quota unsupported                                | There is no universal subscription quota endpoint. Keep explicit unsupported status.                                                                                                                                                                                                                                                                                                                                                                                                  |

Codex/Claude/xAI API-key modes and Meta without its DCA credential remain distinct from their subscription login modes. Upstream's xAI paid-account fallback sends a small inference request to test health; that is not a numeric quota read and must not silently become part of `getQuota()`.

### Transport, lifecycle, and display boundaries

`/Users/ido/Documents/code/ai-auth-login/src/session.ts` delegates `getQuota()` to the adapter after credential checks. Its ordinary operation deadline is currently ten minutes. `/Users/ido/Documents/code/ai-auth-login/src/providers/quota.ts` performs HTTP/JSON handling and discards error bodies. `/Users/ido/Documents/code/ai-auth-login/native/main.go` selects reusable provider-specific HTTP clients; it does not build the quota windows.

The Go management `api-call` route uses a generic HTTP transport and a 60-second request timeout, with explicit proxy selection. Our native transport routes by host, including Antigravity's HTTP/1.1 policy and environment proxy handling. This is a real transport-policy difference, but it cannot itself explain creating one parsed row per model. Preserve existing generation transport behavior. During live diagnosis, compare request/response semantics first; any necessary quota-specific transport adjustment must be isolated and independently justified, not a global client replacement.

`/Users/ido/Documents/code/ai-auth-login/demo/src/client/AccountPanel.tsx` renders every returned window. `/Users/ido/Documents/code/ai-sub-stuff/ai-anime-server/src/components/User/Team/AIUsage/AIAuth.astro` likewise maps `viewQuota.windows`; it does not create the extra model rows. Its progress bar also falls back to zero for unknown percentages, a separate presentation concern. The consuming app has its own installed package copy; source changes here are not proof it is using a new build.

## Decision Log

- 2026-10-22: Follow the user's current request to investigate and write a plan before implementation. Leave the existing three modified source/test files untouched during this turn. No test suite, runtime patch, installation, token refresh, or database mutation was performed for this plan.
- 2026-10-22: Use the management center as the primary reference for quota request and display semantics, and the Go server for transport/authentication behavior. A generation executor is not a quota-normalization reference.
- 2026-10-22: Keep dynamic provider groups. Do not hardcode Gemini/Claude/GPT, two groups, or four rows; preserve an additional Argon group if reported.
- 2026-10-22: Remove model-catalog supplementation from the default quota operation. Do not replace it with guessed grouping or fabricated shared weekly limits.
- 2026-10-22: Treat optional financial/breakdown data separately from rate-limit windows. Retain the public `windows` array for genuine quota windows and add only the metadata/collections needed to represent the upstream distinctions. Correcting previously misleading membership is an observable behavior change and must be documented.
- 2026-10-22: Preserve the intentional Codex client-version override requested earlier by the user. A lower management-center version is not a reason to roll back the package's model-discovery policy during this quota repair.
- 2026-10-22: Do not introduce credit redemption, credit spending, or paid inference into a read-only quota method. These require separate explicit operations if requested later.

## Outcomes & Retrospective

The extra Antigravity rows came from catalog supplementation; the missing Gemini groups were reproduced with a stale quota User-Agent and restored with the current upstream quota identity. Both are fixed. Quota semantics, shared cancellation/deadlines, stream terminal handling, signed replay and provider-specific bugs were also repaired. The completed evidence below supersedes the initial investigation snapshot in the following sections. Source/fixture comparison is not a guarantee of every live account entitlement or complete provider compatibility.

## Context and Orientation

Repository: `/Users/ido/Documents/code/ai-auth-login`. Public quota types are in `/Users/ido/Documents/code/ai-auth-login/src/types.ts`; registered adapters are in `/Users/ido/Documents/code/ai-auth-login/src/providers/registry.ts`. `Quota.windows` currently has no stable bucket identity or distinction between shared groups and balances. `remainingPercent: null` means unknown, while zero means exhausted.

Pinned references checked on 2026-10-22:

- [CLIProxyAPI v8.0.39](https://github.com/router-for-me/CLIProxyAPI/tree/ceb045a129d43f805e93a5e4aef3a59b108f34f7), commit `ceb045a129d43f805e93a5e4aef3a59b108f34f7` (2026-10-22 16:26:48Z). The package's `/Users/ido/Documents/code/ai-auth-login/native/go.mod` currently pins v8.0.36. This plan does not silently change that pin.
- [Management-center quota data](https://github.com/router-for-me/Cli-Proxy-API-Management-Center/tree/714de0760a3ce86094b178fb46f834d34bc4a2a5/src/features/quota/providers), commit `714de0760a3ce86094b178fb46f834d34bc4a2a5` (2026-10-21 10:30:05Z).
- [Antigravity grouping and Kimi/xAI builders](https://github.com/router-for-me/Cli-Proxy-API-Management-Center/blob/714de0760a3ce86094b178fb46f834d34bc4a2a5/src/utils/quota/builders.ts), [request constants](https://github.com/router-for-me/Cli-Proxy-API-Management-Center/blob/714de0760a3ce86094b178fb46f834d34bc4a2a5/src/utils/quota/constants.ts), and [normalizers](https://github.com/router-for-me/Cli-Proxy-API-Management-Center/blob/714de0760a3ce86094b178fb46f834d34bc4a2a5/src/utils/quota/parsers.ts).
- [Management HTTP forwarding](https://github.com/router-for-me/CLIProxyAPI/blob/ceb045a129d43f805e93a5e4aef3a59b108f34f7/internal/api/handlers/management/api_tools.go) and [Devin native quota request/parser](https://github.com/router-for-me/CLIProxyAPI/blob/ceb045a129d43f805e93a5e4aef3a59b108f34f7/internal/auth/devin/user_status.go).

Temporary source snapshots and sanitized probe evidence are under `/tmp/ai-auth-quota-audit-20261022/`. The comparison result is `/tmp/ai-auth-quota-audit-20261022/antigravity-version-comparison.json`; it contains statuses and non-secret request identities, not successful quota payloads. These temporary paths may disappear. The immutable source links and findings above are the durable reference.

## Plan of Work

### 1. Establish the response contract and the missing-group cause

Start with a valid selected Antigravity session and confirm locally that the official UI and package refer to the same account/project. Do not pick the first database record and call it the screenshot's account. Use the normal session authentication flow; never log exported state or credentials. Capture only allowlisted quota fields and relevant response metadata.

Compare the old quota user agent, the pinned management quota user agent, and the package generation user agent using the same endpoint, body, project, and credential. Initially change only that header. If the current management request still yields only Claude/GPT, compare endpoint fallback and project resolution, then inspect the official UI's actual quota response if available. Do not infer the weekly Gemini bucket from `fetchAvailableModels`. If successful evidence remains unavailable, record the limitation and proceed with confirmed code defects, leaving the missing-group acceptance item open.

Result/proof: a sanitized actual response showing group/bucket membership, or an explicit unresolved live-data gap. A 401 response never counts as proof of a header fix.

### 2. Repair Antigravity without manufacturing limits

In `/Users/ido/Documents/code/ai-auth-login/src/providers/antigravity/index.ts`, remove the recently added catalog request and catalog-window append. Preserve model discovery in `listModels()`. Align the quota request with the pinned management contract, keeping its version policy explicit and covered against upstream constants. Resolve the old hardcoded override through a shared quota identity helper in `/Users/ido/Documents/code/ai-auth-login/src/providers/client-versions.ts`; do not automatically reuse generation-specific formatting merely because it is newer.

Parse real summary groups and buckets with upstream-equivalent accepted fraction formats, label fallbacks, period normalization, stable bucket identity, and endpoint fallback behavior. Do not fabricate buckets omitted by the server. Preserve zero and distinguish invalid/missing data from an empty valid observation. Stop network work on cancellation and retain useful failure classification when all endpoints fail.

Extend `/Users/ido/Documents/code/ai-auth-login/src/types.ts` minimally: an optional stable window ID and optional group metadata (ID, name, description) on each window can preserve grouping without maintaining a second duplicated windows tree. Use descriptions only when supplied; do not parse a marketing description into invented quota ownership. Keep `model` for actual model identity, and use group/scope metadata for shared limits.

Result/proof: one public window per usable upstream bucket, with its identity, percentage and reset preserved; no `fetchAvailableModels` request during quota retrieval. A five-bucket response produces five windows even if discovery lists dozens of aliases.

### 3. Correct the same semantic mistakes in other providers

In `/Users/ido/Documents/code/ai-auth-login/src/providers/claude/index.ts`, replace generic top-level iteration with the upstream-recognized usage-window mapping and scoped-limit handling. Preserve independent dollar balances and enabled extra usage once, separately from plan meters. Disabled extra usage must not leak through the generic path. Handle the credit-pool form of `iguana_necktie` without assigning it a weekly duration.

In `/Users/ido/Documents/code/ai-auth-login/src/providers/xai/index.ts`, use the current quota client identity, validate meaningful billing configs, and keep product usage as usage breakdown. Preserve raw period enum strings while normalizing their semantics separately. Keep weekly usage and reset together; never substitute monthly spending or monthly dates for missing weekly data. Preserve partial success explicitly if one billing endpoint fails, without reporting the missing endpoint as zero.

Add optional balance/budget and usage-breakdown collections to `Quota` only as needed by these actual payloads and Codex credits. Use explicit units and distinct used/remaining meanings. Do not duplicate these entries in `windows`. Record this membership correction in the public docs so existing consumers can render the new collections intentionally.

In `/Users/ido/Documents/code/ai-auth-login/src/providers/codex/index.ts`, align aliases, numeric parsing, known duration classification, additional scope identity, and explicit exhausted-state fallback with the upstream builder. Separate credit balance from rate-limit windows. Do not add reset-credit consumption to this method.

In `/Users/ido/Documents/code/ai-auth-login/src/providers/kimi/index.ts`, align valid-row filtering and recognized label/reset inputs for both domains. In `/Users/ido/Documents/code/ai-auth-login/src/providers/meta/index.ts`, validate positive reset timestamps while keeping the documented unknown observation. In `/Users/ido/Documents/code/ai-auth-login/src/providers/devin/index.ts`, distinguish an empty quota observation from actual daily/weekly data, preserving the Go-equivalent binary flow.

Result/proof: each emitted row has a specific upstream source field and meaning. Differential fixtures must not show an extra Claude usage row, xAI product-as-limit row, or arbitrary Kimi empty row. Do not rewrite adapters where the audit found no relevant defect.

### 4. Keep quota reads bounded and make the result visible correctly

Review `/Users/ido/Documents/code/ai-auth-login/src/session.ts`, `/Users/ido/Documents/code/ai-auth-login/src/providers/quota.ts`, and `/Users/ido/Documents/code/ai-auth-login/native/main.go` only where required by quota reads. Introduce an explicit quota operation deadline covering credential refresh and fallback work, rather than inheriting the ten-minute generation default. Proposed SDK policy: 60 seconds total and at most 15 seconds per provider attempt, with the same operation cancellation propagated to every request. This is an intentional tighter SDK bound, not a claim that upstream's per-request 60-second policy is identical. No detached request may survive timeout or session close.

Render group headings, separate balances and usage breakdown, and unknown values in `/Users/ido/Documents/code/ai-auth-login/demo/src/client/AccountPanel.tsx`. Use stable bucket IDs for row keys. The package must supply correct semantics; the app must not deduplicate guessed groups to compensate for wrong package output.

Update `/Users/ido/Documents/code/ai-auth-login/docs/sdk.md`, `/Users/ido/Documents/code/ai-auth-login/docs/compatibility.md`, and the quota sections of `/Users/ido/Documents/code/ai-auth-login/docs/request-parity.md` with the exact source pins and remaining limitations. Do not rewrite unrelated historical generation claims as freshly verified facts. Any consumer edit to `/Users/ido/Documents/code/ai-sub-stuff/ai-anime-server/src/components/User/Team/AIUsage/AIAuth.astro` is a separate, explicit follow-up after the package contract/build is ready.

Result/proof: no indefinite or ten-minute quota spinner, no stale account result after logout/switch, correct grouping and financial presentation in the demo, and a verified installed-build identity before claiming the consuming app is fixed.

## Concrete Steps

The commands below are for the later implementation phase. They were not run as implementation validation during this planning turn.

1. Establish the baseline and preserve unrelated work:

   ```sh
   cd /Users/ido/Documents/code/ai-auth-login
   git status --short
   git diff -- src/providers/antigravity/index.ts test/providers/antigravity.test.ts test/providers/quota.test.ts
   ```

   Expected starting changes: those three files plus this plan. Inspect any additional changes before proceeding. Save the existing diff before replacing the incorrect supplementation; do not reset the checkout.

2. During implementation, add focused response-contract fixtures to the existing provider quota tests and replace the catalog-supplement expectations. Keep fixture provenance: upstream sample/test or sanitized live capture. Include the screenshot-shaped five-bucket case as a clearly synthetic structural case, not as a captured Google response. Run the actual pinned upstream pure builders against the same inputs where feasible; otherwise record a field-by-field expected mapping grounded in the cited upstream functions.

3. Run focused checks after the quota changes:

   ```sh
   cd /Users/ido/Documents/code/ai-auth-login
   npm run check
   node_modules/.bin/tsc -p tsconfig.test.json
   node --test dist-test/test/providers/quota.test.js dist-test/test/providers/antigravity.test.js
   npm run check --prefix demo
   npm test --prefix demo
   ```

   Expected: successful type checks and relevant tests, including corrected membership assertions. Use local native build prerequisites if needed. A passing test that merely repeats the implementation's assumptions is not acceptance.

4. Once focused checks pass, run the package's normal verification once:

   ```sh
   cd /Users/ido/Documents/code/ai-auth-login
   npm test
   npm run build
   npm run build:demo
   npm run format:check
   mkdir -p /tmp/ai-auth-quota-parity-build
   npm pack --ignore-scripts --pack-destination /tmp/ai-auth-quota-parity-build
   ```

   Pass the exact newly emitted tarball path to `/Users/ido/Documents/code/ai-auth-login/scripts/package-smoke.mjs`. Record its checksum and distinguish source, built demo, packed artifact, and consuming-app installation. Do not reuse the previous quota-fix tarball, silently publish, or install into the consuming app during planning.

5. Compare the corrected demo/package against the official UI and CLIProxyAPI using the same account/project and close timestamps. Record bucket IDs/count, names, remaining values, and reset times. Record any timing/rounding difference separately. Missing live credentials leave this acceptance item pending, not passed.

## Validation and Acceptance

- Antigravity: fixtures with two, four, and five buckets; a new/unrecognized group preserved; many model aliases do not change the window count; no catalog request from `getQuota()`; zero, one, numeric strings and percentage strings; missing/invalid values; snake/camel keys; unknown/normalized periods; empty first endpoint followed by useful fallback; all-empty versus all-error responses; stable bucket IDs and group metadata.
- Claude: enabled extra usage appears once in financial data; disabled extra usage does not appear as a plan window; plan keys, scoped Fable limits, dollar-denominated credit pools, and null values match the reference. Unknown top-level objects do not automatically become limits.
- xAI: product breakdown is not a remaining-quota window; raw weekly enum preserved; empty configs do not invent weekly/monthly rows; independent weekly/monthly clocks; zero-cap/zero-use handling; prepaid balance and on-demand budget use correct units; partial endpoint failure remains visible; no inference probe.
- Codex: ordinary, code-review and additional scopes; numeric strings and supported aliases; swapped primary/secondary duration classification; weekly/monthly periods; explicit limit flags with absent percentage; unknown/unlimited credits; no automatic credit redemption.
- Kimi and Kimi AI: valid limits plus summary/monthly retained, empty details excluded, correct domain, counts and reset inputs preserved. Meta: missing `subs_usage` stays unknown, real zero preserved, nonpositive timestamps rejected, no credential fields retained. Devin: equivalent binary/JSON values and empty-observation behavior checked.
- All providers: unsupported credential types stay unsupported; quota reads do not increment inference counters; cancellation/timeout/session close stop fallback and release resources; account switching cannot publish stale results; repeated failed reads do not exhaust the native worker pool. Preserve existing generation/stream transport behavior.
- Live acceptance: a successful same-account comparison is required before claiming the missing Gemini group is fixed. A source diff, screenshot-shaped fixture, HTTP 401, or package smoke test is not that proof.

## Idempotence and Recovery

Keep each milestone independently reviewable. Save the starting diff before editing the three already-modified files. Replace only the identified quota blocks and associated assertions; never discard unrelated checkout changes with a repository reset.

Quota diagnostics are reads. Do not consume reset credits, run paid health generation, change account spending settings, or persist raw provider bodies. If a normal login refresh is later necessary, preserve rotating credentials through the existing session mechanism and do not overwrite a concurrently changed saved connection.

If a parsing change fails validation, restore only that milestone's edits and retain the fixture and evidence explaining the failure. A failed live comparison must remain visible in Progress; do not restore guessed model windows to conceal missing groups. If the public data-shape change needs adjustment, retain group/balance distinctions rather than moving everything back into ambiguous windows.

Do not publish or install an unverified artifact. For later consuming-app installation, record its current resolved package and lockfile state first; verify the new artifact actually resolves there and keep the previous artifact available for rollback. Moving this plan to completed requires the promised implementation checks and an explicit account of any remaining live-verification gap.

## Expanded audit execution log

The user explicitly authorized parallel agents and implementation. After an initial account-usage interruption, the user removed the limit and the agents resumed. Current ownership separates Antigravity, Claude, Codex, xAI, Kimi/Meta/Devin, Gemini/Vertex/AIStudio/compatibility, shared stream/replay, session lifecycle, native transport, and demo rendering. Root owns public types, shared quota HTTP handling, integration checks, and final evidence.

Latest source was checked again on GitHub during implementation: CLIProxyAPI release v8.0.39 and management commit 714de0760a3ce86094b178fb46f834d34bc4a2a5 remain current. Native dependency has been upgraded from v8.0.36; host compilation succeeded, broader verification is pending.

First-round confirmed additional findings: Anthropic compatibility streams did not stop at message_stop on persistent sockets; AI Studio malformed relay responses could leave the request promise pending; Devin locally rejected requests before authoritative native preparation, and tool fragments could repeat names. Upstream .39 also changes Antigravity chat reasoning replay context hashing when tools change. Fixes and independent regression cases are being reviewed. These are not yet final acceptance claims.

Completion gates added: all registered provider paths reviewed against the pinned current source; appropriate focused reproductions; full package and demo checks; native transport/replay checks; independent second review of fixes; package artifact verification; explicit residual server-feature and live-account boundaries. No publishing or consumer installation is included implicitly.

### Live Antigravity cause established

At 2026-10-22 18:49Z, a normal refresh of the single saved local development connection succeeded and was persisted with a compare-and-swap guard. Same credential, project, URL and body, varying only User-Agent: cli/1.0.13 returned only Claude/GPT (2 buckets); management hub/2.23.0 and generation hub/2.24.0 returned Gemini, Claude/GPT and Argon (5 buckets). This establishes the stale quota User-Agent as the missing-group cause for that session. Catalog supplementation was unnecessary. Sanitized evidence: `/tmp/ai-auth-quota-audit-20261022/antigravity-refreshed-comparison.json`. Account was not independently matched to the screenshot, so no assertion is made about reproducing its exact percentages.

### First integrated verification round

Shared TypeScript compilation passed after fixture-type repairs. First full package suite (current native host v8.0.39, local loopback fixtures, isolated writable replay storage) ran 279 tests: 277 passed, two failed. One old Claude fixture omitted now-required model identity; one assertion expected the older context-window failure mapping whereas v8.0.39 maps it to incomplete/max_output_tokens. Both are being updated against upstream behavior, with stronger terminal assertions, not simply suppressed. Subsequent signature-replay work adds further cases, so this is an intermediate result only.

### Final verification and completed outcome

All thirteen registered provider IDs were included in the source review. Separate agents covered Antigravity, Claude, Codex, xAI, Kimi/Kimi AI/Meta/Devin, Gemini/Interactions/Vertex/AI Studio/OpenAI compatibility, native transport, session lifecycle, replay/recovery and demo presentation. Independent reciprocal review found and closed additional signed-text/media-boundary defects; the final review reported no remaining actionable findings in that audited scope.

Confirmed repairs beyond quota: native dependency v8.0.39; Claude terminal-event handling and context-window exhaustion; malformed AI Studio relay settlement; Vertex Imagen prompt precedence; Devin native request preparation and signed reasoning/tool fragments; bounded refresh cancellation with shared waiters and stale-state guards; Gemini/Antigravity signed visible-text/thought/tool replay including detached signatures; recovered-generation signature invalidation; Antigravity tool-menu context parity; native compression support. Retry safety continues to exclude automatic tool replay.

Final verification (2026-10-22 19:02Z):

- Full package suite: **326/326 passed**, no failures/skips/cancellations, using compiled final sources, native helper and isolated writable replay storage. The suite includes 12 actual public SDK/native IPC/local WebSocket integration cases for Codex and xAI, and 25 signed Gemini replay cases.
- Demo suite: **17/17 passed**. Package and demo TypeScript checks passed. Final demo build passed.
- Differential comparison: **23/23 passed** by executing original pinned management builders/helpers and current adapters. Intentional numeric-zero reset rejection is documented. No unexpected differences.
- Native `go test ./...` passed. Six Darwin/Linux/Windows arm64/amd64 targets built and their module identities verified as v8.0.39. Only host runtime was executed.
- Formatting and `git diff --check` passed.
- Exact local tarball clean-install smoke passed: SDK import, all 13 providers, offline CLI, bundled HTML/assets, invalid-port/occupied-port behavior and SIGTERM cleanup. Actual archive contains six native binaries plus notices and excludes Go source/modules.

Artifact: `/tmp/ai-auth-quota-parity-build/ai-auth-login-1.2.0.tgz`, **71,275,010 bytes**, SHA-256 `7f048f9706e8d71304643cf2100abdef3d91db6ec8994a75b59fa3adb03a9db2`. The artifact contains the verified final implementation and demo; this completion log was updated after packaging. Nothing was published or installed into the consuming application.

Evidence logs: `/tmp/ai-auth-audit-20261022-progress/full-final.log`, `demo-tests-final.log`, `demo-build-final.log`, `quota-differential.json`, `native-all-platforms.log`, `format-final.log`, `pack-final.json`, and `package-smoke-final.log`. Sanitized live adapter evidence: `/tmp/ai-auth-quota-audit-20261022/antigravity-adapter-live-verification.json`. Temporary evidence can expire; source pins, checked behaviors and artifact identity are recorded here durably.

Remaining boundaries: no claim that every live provider account or optional upstream configuration works. Credential pools, scheduler/cooldowns, distributed storage, credit-spending policy and management-server administration remain deliberate server-level gaps described in `/Users/ido/Documents/code/ai-auth-login/docs/server-feature-gaps.md`. Financial/breakdown collections require consumers to render the corrected public contract; the bundled demo does. The separate Astro installation remains unchanged. This audit closes known reproducible findings, not a mathematical guarantee of zero future bugs.

Lesson: quota request identity and quota semantics need independent reference coverage; importing a newer Go executor does not automatically repair TypeScript quota parsing or SDK reasoning state. Initial tests that repeated catalog supplementation assumptions were replaced with original-source differential evidence and a controlled live comparison. Signed replay needed a second review of semantic boundaries after each change, because valid signatures must never be attached to different text, media segments or generations.
