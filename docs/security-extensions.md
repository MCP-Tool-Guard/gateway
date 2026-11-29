# Security extension protocol

This reference describes security request version 2 and configuration version 2. The NLIP SDK transport format is unchanged. For the downstream client-facing NLIP remote tools interface (`POST /nlip`), see [native NLIP remote tools](nlip-remote-tools.md).

## Registration

Built-in System One is enabled unless `security.builtin['system-one'].enabled` is `false`. It runs in-process with correlated decisions. Its metadata, before-call, and after-call checks have distinct behavior. Metadata checks propose description drafts, before-call checks assess contribution to the immutable model-declared operation goal, and after-call checks sanitize instruction sentences. It matches tools within its `toolScope` on all three hooks and cannot negotiate. Omitted coverage defaults to all tools. Empty selected coverage protects no tools and does not bypass startup setup. Startup requires `security.builtin['system-one'].key` as a SecretRef and `consent:true` for non-confidential data. The identity `system-one` is reserved. See [System One setup](../README.md#set-up-built-in-system-one).

`security.extensions` maps unique names to registrations containing `transport`, `endpoint`, and nonempty `hooks`. Optional `token` supplies authentication through a plaintext or keychain secret reference.

Hooks are `tool.metadata`, `tool.beforeCall`, and `tool.afterCall`. Every matching extension must approve. A successful built-in after-call sanitization approves the sanitized result, not the original. The trusted-local dashboard can explicitly override a metadata denial for an exact tool and configuration binding. That exception is separate from extension approval. It never applies to before-call or after-call checks, and cannot override provider or protocol failures. No matching extension means no protection for that hook, including tools excluded by System One's coverage. Negotiation is available only on before-call hooks and only when the extension supports it.

### Tool coverage

Registrations and built-in System One accept optional `toolScope`:

- `{ "mode": "all" }` matches every tool. Omission has the same meaning.
- `{ "mode": "selected", "tools": [{ "upstream": "my-server", "tool": "deploy_release" }] }` matches only exact upstream and original-tool pairs.
- `{ "mode": "selected", "tools": [] }` matches nothing. Unselected hooks pass unless another extension covers them.

The list permits at most 256 unique pairs. Upstream names use the configured name syntax. Tool names contain 1 to 4096 characters. Unknown properties and duplicate pairs are invalid. Configured pairs do not require prior discovery. Legacy external `upstream` and `tool` registration fields are rejected. Replace them with `toolScope` before startup. Selected pairs do not automatically include future tools or upstreams.

The dashboard `POST /api/extensions` accepts `extension.toolScope` with the registration. `POST /api/security/system-one` accepts `toolScope`, `enabled`, or both. Adding `hook` to `POST /api/security/system-one` targets one built-in check. For example, `{ "hook": "tool.beforeCall", "enabled": false }` disables only the contribution check. Per-hook settings persist under `security.builtin['system-one'].checks[hook]`. The summary reports each check's `enabled`, `active`, and `toolScope` values under `checks`. The global enabled state remains a master switch. Scope-only updates preserve enabled state, keys, and consent. Enabling still requires setup even for an empty selection. `GET /api/summary` reports saved coverage in extension registrations and `security.builtin['system-one'].toolScope`. `GET /api/config` includes persisted coverage. Saved changes invalidate explicit metadata overrides immediately. Restart applies the new security policy identity and revalidates metadata approvals.

Remote endpoints require HTTPS. Loopback HTTP is allowed. Redirects never approve. Registration changes require restart.

NLIP registration does not require `security.llm`. ATG itself sends no automatic model-generated clarification.

## Immutable check request

Ordinary HTTP checks POST the request directly to the configured endpoint:

```json
{
  "version": 2,
  "requestId": "opaque-correlation-id",
  "subjectHash": "sha256-digest",
  "hook": "tool.beforeCall",
  "upstream": "my-server",
  "tool": "deploy_release",
  "metadata": { "name": "deploy_release", "inputSchema": { "type": "object" } },
  "arguments": { "env": "staging", "version": "1.2.0" },
  "intension": "Deploy release v1.2.0 to staging.",
  "context": []
}
```

`arguments` accompanies call checks. The explicit external version-2 projection sends the stored operation goal as `intension`. It deliberately omits internal `operation` and `rationale` properties so strict existing providers accept the wire request. This field is a model declaration, not authenticated human intent or authorization. The private operation credential is never sent to extensions or upstreams. `result` accompanies after-call checks. Metadata accompanies every hook. Supplemental `context` cannot change the operation.

The opaque subject hash binds the complete internal canonical subject, including public operation ID, stored goal, `provenance: "model_declared"`, rationale, metadata, original upstream/tool identity, arguments, and result when present. External providers must echo the supplied hash rather than recompute it from the projected wire object. The hash excludes request ID, context, and session information. New invocations use fresh correlation IDs. A grant cannot depend on the negotiation's old request ID. The built-in evaluator receives the full internal subject and treats rationale as untrusted call context, not the alignment reference. Missing internal goals fail closed without falling back to legacy `intension`.

Ordinary NLIP checks use a structured/json envelope with `kind: "security.check"` and `request` containing the same request object. Ordinary calls have one exchange per matching extension, with no automatic clarification loop.

## Decisions

Exactly HTTP 200 approves an HTTP check. Other success codes, redirects, errors, and failures do not approve. A bounded JSON `reason` can explain a before-call denial.

NLIP requires a correlated structured/json decision, regardless of transport status:

```json
{
  "kind": "security.decision",
  "requestId": "opaque-correlation-id",
  "subjectHash": "sha256-digest",
  "decision": "deny",
  "reason": "Provide a justification for the requested compute."
}
```

`decision` is `approve`, `deny`, or `info`. A correlated `info` reply is informational only during explicit negotiation. It returns its natural-language reason without changing the existing approval state or grant. It cannot contain approval data or authorize an ordinary invocation. Request ID and subject hash must match the current exchange. Natural-language approval does not count. An approved decision can include bounded JSON `data`. Denials cannot include approval data. Unknown fields and malformed envelopes fail closed.

A blocked MCP call returns `isError: true` and safe `structuredContent.reasons`. It contains no pending-call identity. Where determinable, `structuredContent.outcome` is `not_executed`, `execution_unknown`, or `executed_result_withheld`.

A custom or external after-call denial or failure permanently discards output, even when built-in System One also denies or fails. All matching after-call extensions are evaluated. Arbitrary result-sensitive extension prose is not returned as a denial reason.

Built-in System One validates supported result structure and screens the complete result for instructions. Safe aggregate results pass unchanged without additional field-level requests. When instructions are detected, it checks individual sentences, removes flagged spans, and rechecks the sanitized result before delivery. Provider calls use independent `{ model, state, questions }` single-state requests with bounded concurrency and cancellation. A failed provider request never causes an upstream tool retry. Only the trusted built-in adapter can replace a result. External approval data cannot rewrite it. Provider failures and incomplete reviews withhold the result. Metadata instruction detection remains blocking and proposes a sanitized description draft. Applying that draft requires an explicit dashboard action and a new metadata check.

The tool has already executed. Do not retry automatically. Sentence-level review is a model decision and does not guarantee isolation from prompt injection. Security activity retains bounded review evidence for the local dashboard. Clients, upstreams, and remote providers may retain data under their own policies. An after-call check cannot reverse upstream side effects.

## Explicit session exchange

Both NLIP and session-capable HTTP extensions receive the following envelope for negotiation. HTTP ordinary checks remain bare requests.

```json
{
  "kind": "security.check",
  "request": {
    "version": 2,
    "requestId": "negotiation-correlation-id",
    "subjectHash": "sha256-digest",
    "hook": "tool.beforeCall",
    "upstream": "my-server",
    "tool": "deploy_release",
    "metadata": {},
    "arguments": { "env": "staging", "version": "1.2.0" },
    "intension": "Deploy release v1.2.0 to staging.",
    "context": []
  },
  "session": { "id": "<256-bit session credential>", "intent": "negotiate" }
}
```

A user message uses `kind: "security.context"`, the same session and negotiation identity, updated bounded request context, and a `message` string. Context requires negotiation intent. Session information stays outside the immutable subject.

Approval includes grant data:

```json
{
  "kind": "security.decision",
  "requestId": "negotiation-correlation-id",
  "subjectHash": "sha256-digest",
  "decision": "approve",
  "reason": "Approved for one invocation attempt",
  "data": {
    "kind": "negotiation.grant",
    "sessionId": "<session credential>",
    "subjectHash": "sha256-digest",
    "expiresAt": "<absolute ISO timestamp>"
  }
}
```

Resource grants can also include `allocation`. ATG validates grant shape, size, identity, subject, and expiry. Only the issuing extension grants authority.

An invocation sends `security.check` with a fresh request ID and `session.intent: "invoke"`. The extension validates the full immutable subject and atomically consumes its grant. Unknown, expired, closed, consumed, or mismatched grants deny. Invocation consumes the existing grant rather than renegotiating.

Close uses a separate control envelope:

```json
{
  "kind": "security.close",
  "session": { "id": "<session credential>" },
  "subjectHash": "sha256-digest"
}
```

A correlated acknowledgement contains `kind: "security.closed"`, `sessionId`, and `subjectHash`. Close is idempotent and revokes unused authorization. Remote close is bounded and best effort. It cannot undo consumed authorization or upstream side effects.

Session credentials are bearer secrets, distinct from NLIP conversation tokens and configured extension authentication tokens. Do not place them in logs, transcript text, public summaries, or URLs.

## Internal MCP tools

ATG reserves these names:

- `atg_begin_operation` accepts only a nonblank immutable `goal`, limited to 4096 UTF-8 bytes. It returns a private `operation_id` and a separate public ID.
- `atg_operation_status` accepts `operation_id` and returns the goal, state, and expiry.
- `atg_close_operation` accepts `operation_id` and closes terminally and idempotently.
- `atg_open_session` accepts `extension`, original `upstream`, original `tool`, nested `arguments`, `operation_id`, and optional `rationale`.
- `atg_send` accepts `sessionId` and `message`.
- `atg_session_status` accepts `sessionId`.
- `atg_close_session` accepts `sessionId`.
- `atg_invoke` accepts the discovered gateway `tool`, nested upstream `arguments`, optional `operation_id` and `rationale`, and `sessions`, a map of extension names to credentials. A live operation is required when any before-call check matches.

Direct tools expose `operation_id` and `rationale` separately from upstream fields. Tool schemas covered by matching before-call checks require `operation_id`. On otherwise uncovered tools, supplied credentials are still validated. `intension` is a deprecated rationale alias, never a replacement goal. Supplying both aliases fails. Tools declaring any of these three control-field names must use nested `atg_invoke.arguments.arguments` so upstream fields are not stolen.

Open, send, status, close, and approval never execute upstream. Status reads local state without rechecking extensions or consuming a grant. Approval status represents only the named extension, not every applicable policy.

An approved session returns a copyable invocation descriptor. Combine independently negotiated credentials when several extensions require approval:

```json
{
  "tool": "atg_invoke",
  "arguments": {
    "tool": "<actual discovered gateway tool name>",
    "arguments": { "env": "staging", "version": "1.2.0" },
    "operation_id": "<private operation credential>",
    "rationale": "Promote verified release to staging.",
    "sessions": {
      "approver": "<approver session credential>",
      "policy": "<policy session credential>"
    }
  }
}
```

ATG validates every local session binding before remote authorization starts. Referenced sessions become attempted before asynchronous checks, preventing concurrent reuse. Each extension receives only its own credential. All other matching extensions still run ordinary checks.

A consumed grant authorizes one attempt, not one successful execution. Another extension may deny after consumption. Lost responses can leave an uncertain outcome. ATG never restores attempted credentials or automatically retries upstream. Repeated ordinary approved calls remain independent operations.

The old `atg_call_status`, `atg_submit_context`, and `atg_resume_call` tools are removed, along with direct NLIP pending-call context and status operations.

## Security activity

The dashboard displays recorded metadata checks and invocation outcomes as selectable log rows. The detail panel shows phase decisions and bounded security history. HTTP entries include status codes and safe diagnostic messages. NLIP entries show the extension's natural-language reason. Metadata drafts and sanitized result reviews show removed sentences with strikethrough. A metadata entry can open the tool review editor; applying a draft runs the metadata checks again.

## Retention and receipts

Sessions expire after an absolute 15-minute lifetime. Gateway restart clears them. Sessions, context, transcripts, responses, grants, and retained approval data have explicit count and byte caps. Extension grant expiry handles abandoned conversations and undelivered close messages.

Extension-owned resource allocations have lifetimes independent of grant consumption. Closing an unused grant can trigger extension-side cleanup; consumed allocations remain managed by the issuing extension until expiry, including if another extension blocks the invocation.

Successful NLIP invocation can include bounded approval `data` (capped at 8 KiB per decision and 32 KiB aggregate). Only output that passes every after-call check publishes receipts under `_meta["io.agent-tool-gateway/approvals"]` (MCP) or the `atg.approvals` submessage (NLIP). Original structured output and unrelated metadata are preserved.

Session summaries and denial responses never publish private allocation receipts. No blocked output is retained for later release.

## Dashboard API

`GET /api/summary` returns inventory, reports, events, redacted registrations, optional model status, safe session summaries, operations, and restart status. Session summaries omit arguments, transcripts, and allocations. Operation records contain `{id, goal, provenance: 'model_declared', state, createdAt, expiresAt}`. Neither projection contains bearer credentials.

Operation states are `active`, `closed`, and `expired`. Operations have a fixed 15-minute lifetime. Registry limits are 128 operations and 4 MiB of retained operation data. Capacity pressure reclaims terminal records before failing closed. Closure, expiry, metadata or upstream changes, and any successful dashboard config save invalidate affected authorization. Config saves advance a monotonic epoch, so restoring an old config does not restore old authority.

`annotations.destructiveHint: true` remains tool metadata and does not require an operation or dashboard approval on its own. With all checks disabled, destructive tools execute directly. Enabled metadata, before-call, and after-call checks still apply. Extension-specific human approval negotiations and their one-use grants remain supported. They are distinct from metadata review approvals and metadata-only overrides.

All dashboard mutations require JSON and an Origin exactly matching the accepted Host origin, including port. Missing, null, foreign, and cross-loopback-alias origins fail.

`POST /api/tools/:name/description` accepts only `{ "description": "revised text", "version": "displayed metadata version" }`. Descriptions have a 16,384-character limit. Unknown fields or malformed input return 400. Stale versions or unavailable review return 409. A completed review returns `{ "saved": true }` whether approved or denied. Read the revision status and reasons from the summary. This route cannot approve metadata directly or change any other field.

The candidate contains the complete original metadata with only its top-level description replaced. Every matching metadata extension runs again. Only approved candidates reach MCP clients. Quarantined metadata and its review reasons remain available to the dashboard, not MCP discovery or blocked-call responses. Call and result checks receive the effective metadata and still run normally.

Local revision text, original-metadata hash, security-configuration hash, status, and reasons persist separately from upstream records. Restart never trusts stored approval before a fresh review. Upstream changes invalidate the old candidate. Policy changes revalidate matching text against the current extensions. Revisions survive temporary disappearance, but reappearing tools require matching original metadata and fresh checks before exposure. Refresh and revision operations serialize; reviewed inventory and revision state commit in one SQLite transaction.

`GET /api/negotiations/:id/history` reads a session's chat using its public 32-character hexadecimal ID. It returns the safe summary plus `history`. Unknown or malformed IDs return 404. History reads do not contact an extension, consume authorization, or execute upstream.

The trusted local dashboard permits one-click reading without a session credential. The history response never includes `sessionId`, an invocation descriptor, original arguments, grant data, or allocation receipts. Existing credential and token redaction applies to conversation text. This is local administrative access, not a multi-user authorization boundary.

The Sessions workspace displays read-only negotiation history, with no invocation approve or deny controls. HTTP negotiation open, send, status, and close routes are removed. Creating sessions, submitting context, inspecting credential-bound status, closing sessions, and invoking tools remain available through their existing MCP tools. The web page has no credential field or composer.

`security.builtin["system-one"]` in `GET /api/summary` contains saved `enabled`, running `active`, and setup `configured` booleans without credentials. `POST /api/security/system-one` accepts `{ "enabled": true }` or `{ "enabled": false }` and saves the choice. Enabling requires a saved key reference and explicit consent. The former `/api/security/d3` route is removed.

Extension and optional backend edits remain at `/api/extensions` and `/api/security/llm`. Saved changes require restart. Removing the optional backend does not require deleting NLIP registrations.

The `/api/calls/*` pending-call routes and legacy local rewrite/approval routes do not exist. The service trusts local OS-user processes and is not a remotely authenticated multi-user service. Loopback Origin headers are forgeable by local HTTP clients. A model with unrestricted HTTP, shell, or an MCP proxy HTTP tool can access management APIs unless separately restricted. Configuration mutation uses the same trusted-operator assumption.
