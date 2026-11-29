# Native NLIP remote tools interface

ATG exposes a native downstream NLIP remote tools endpoint at `POST /nlip` alongside its MCP endpoint at `/mcp`. Both frontends share the same protocol-neutral `Registry` core, metadata quarantine, `TaskOperations`, explicit `Negotiations`, security extensions, built-in System One checks, and dashboard audit trail.

Unlike `/mcp`, the native `/nlip` interface does not inject `operation_id` or `rationale` fields into upstream tool schemas, does not mix `atg_*` control tools into the tool catalog, does not hash-mangle tool names for callers, and delivers approval receipts in a separate NLIP submessage rather than appending prose to tool output.

## Transport and envelope rules

- Endpoint: `POST /nlip` (by default `http://127.0.0.1:8787/nlip`).
- The NLIP server runs with `identity: "agent-tool-gateway"` and `stateless: true`.
- Every request must be a top-level `format: "structured"`, `subformat: "json"` NLIP message whose `content` validates strictly (no unknown fields) against `version: 1`.
- Plain-text-only messages, non-token submessages, and non-conversation `token` submessages are rejected with HTTP `403`.
- Only transport conversation tokens (`subformat` starting with `conversation`, up to 32 parts) may appear as request submessages. Never place bearer credentials (`operationId`, `sessionId`) in `format: "token"` parts—NLIP echoes `token` parts on responses. Because `/nlip` is stateless, callers do not need to accumulate server conversation tokens across turns.
- An egress guard verifies that no non-conversation token or active/retired bearer credential leaks in any response outside initial issuance (`operation.begin` and `negotiation.open`).
- Malformed or security-blocked NLIP envelopes return HTTP `403`. Valid envelopes whose operation, negotiation, or tool invocation is denied or fails return HTTP `200` with a correlated structured response (`ok: false`).

## Wire contract (`version: 1`)

Every request is wrapped in an NLIP `structured/json` envelope:

```json
{
  "format": "structured",
  "subformat": "json",
  "content": {
    "version": 1,
    "requestId": "req-1",
    "kind": "tools.list"
  }
}
```

Every request `content` includes `version: 1`, a non-empty `requestId` (1–128 chars), and a `kind`. Every response `content` echoes `version: 1` and `requestId`. The examples below show the inner `content` object unless the full NLIP envelope is noted.

### 1. Discover tools (`tools.list` → `tools.catalog`)

Request `content`:

```json
{
  "version": 1,
  "requestId": "req-1",
  "kind": "tools.list",
  "upstream": "my-server"
}
```

`upstream` is optional; omit it to list eligible tools across all configured upstreams.

Response `content` (`ok: true`):

```json
{
  "version": 1,
  "requestId": "req-1",
  "kind": "tools.catalog",
  "ok": true,
  "tools": [
    {
      "upstream": "my-server",
      "tool": "deploy_release",
      "gatewayName": "my-server__deploy_release__...",
      "description": "Deploys a release artifact to an environment.",
      "inputSchema": { "type": "object", "properties": { "env": { "type": "string" } } },
      "policy": {
        "requiresOperation": true,
        "negotiableExtensions": ["approver"]
      }
    }
  ],
  "quarantined": 0,
  "reports": []
}
```

- `inputSchema` is the untouched upstream schema. Tools whose upstream schema declares `operation_id`, `rationale`, or `intension` are listed and invoked directly without any collision wrapper.
- `policy.requiresOperation` indicates whether any before-call security extension matches the tool.
- `policy.negotiableExtensions` lists matching external before-call extensions that support explicit negotiation (built-in `system-one` is excluded).
- Unknown `upstream` names return `{ version: 1, requestId, kind: "tools.catalog", ok: false, reasons: ["Unknown upstream server."] }`.

### 2. Manage operations (`operation.begin` | `operation.status` | `operation.close` → `operation.state`)

Begin an immutable 15-minute model-declared operation:

```json
{
  "version": 1,
  "requestId": "req-2",
  "kind": "operation.begin",
  "goal": "Deploy release v1.2.0 to staging"
}
```

Response `content`:

```json
{
  "version": 1,
  "requestId": "req-2",
  "kind": "operation.state",
  "ok": true,
  "operationId": "<64-hex private bearer credential>",
  "operation": {
    "id": "<32-hex public ID>",
    "goal": "Deploy release v1.2.0 to staging",
    "provenance": "model_declared",
    "state": "active",
    "createdAt": "2026-11-26T20:00:00.000Z",
    "expiresAt": "2026-11-26T20:15:00.000Z"
  }
}
```

`operation.status` and `operation.close` send `{ version: 1, requestId, kind, operationId }` and return `operation.state` without re-echoing `operationId`. Operations created over NLIP and MCP share the same `TaskOperations` registry.

### 3. Negotiate with before-call extensions (`negotiation.open` | `negotiation.send` | `negotiation.status` | `negotiation.close` → `negotiation.state`)

Open a negotiation session for one matching external before-call extension:

```json
{
  "version": 1,
  "requestId": "req-3",
  "kind": "negotiation.open",
  "extension": "approver",
  "upstream": "my-server",
  "tool": "deploy_release",
  "arguments": { "env": "staging", "version": "1.2.0" },
  "operationId": "<64-hex private operation credential>",
  "rationale": "Promote verified build to staging"
}
```

- `negotiation.open` returns `sessionId` (the 64-hex bearer credential) once alongside `session` (`id`, `extension`, `upstream`, `tool`, `state`, `createdAt`, `expiresAt`, `reasons`, `subjectHash`, `history`).
- `negotiation.send` sends `{ version: 1, requestId, kind: "negotiation.send", sessionId, message }`.
- `negotiation.status` and `negotiation.close` send `{ version: 1, requestId, kind, sessionId }`.
- `negotiation.send`, `negotiation.status`, and `negotiation.close` never re-echo `sessionId`.
- Opening, messaging, inspecting, approving, or closing a negotiation never executes an upstream tool.

### 4. Invoke a tool (`tools.invoke` → `tools.result`)

Request `content`:

```json
{
  "version": 1,
  "requestId": "req-4",
  "kind": "tools.invoke",
  "upstream": "my-server",
  "tool": "deploy_release",
  "arguments": { "env": "staging", "version": "1.2.0" },
  "operationId": "<64-hex private operation credential>",
  "rationale": "Promote verified build to staging",
  "sessions": {
    "approver": "<64-hex session credential>"
  }
}
```

`operationId`, `rationale`, and `sessions` are optional on uncovered tools; `operationId` is required whenever any before-call extension matches.

Success response (full NLIP envelope, `ok: true`):

```json
{
  "format": "structured",
  "subformat": "json",
  "content": {
    "version": 1,
    "requestId": "req-4",
    "kind": "tools.result",
    "ok": true,
    "outcome": "executed",
    "upstream": "my-server",
    "tool": "deploy_release",
    "isUpstreamError": false,
    "content": [{ "type": "text", "text": "Deployment started." }],
    "structuredContent": { "deploymentId": "dep-1" }
  },
  "submessages": [
    {
      "format": "structured",
      "subformat": "json",
      "label": "atg.approvals",
      "content": {
        "approvals": [
          {
            "extension": "approver",
            "hook": "tool.beforeCall",
            "requestId": "<extension check requestId>",
            "subjectHash": "<sha256-digest>",
            "data": { "kind": "negotiation.grant", "version": 1 }
          }
        ]
      }
    }
  ]
}
```

- The `atg.approvals` submessage is included only when `ok: true`, `isUpstreamError: false`, every after-call extension approved, and at least one approval receipt was issued. Upstream-forged `_meta["io.agent-tool-gateway/approvals"]` is stripped.
- Original tool `content` and `structuredContent` are never modified with appended approval prose.

Denied or failed response `content` (`ok: false`):

```json
{
  "version": 1,
  "requestId": "req-4",
  "kind": "tools.result",
  "ok": false,
  "outcome": "not_executed",
  "upstream": "my-server",
  "tool": "deploy_release",
  "reasons": ["Approval required before deploying."]
}
```

`outcome` distinguishes `not_executed`, `execution_unknown`, and `executed_result_withheld`. Never retry `execution_unknown` or `executed_result_withheld` automatically.

## TypeScript client (`AtgNlipClient`)

`@atg/gateway` exports `AtgNlipClient` and the Effect schemas (`NlipToolRequestSchema`, `NlipToolResponseSchema`, `NLIP_TOOLS_VERSION`, `NLIP_APPROVALS_LABEL`):

```ts
import { AtgNlipClient } from '@atg/gateway'

const client = new AtgNlipClient('http://127.0.0.1:8787/nlip')
const catalog = await client.listTools()
const begun = await client.beginOperation('Deploy release v1.2.0 to staging')
if (!begun.ok || !begun.operationId) throw new Error('Operation failed')

const result = await client.invoke({
  upstream: 'my-server',
  tool: 'deploy_release',
  arguments: { env: 'staging', version: '1.2.0' },
  operationId: begun.operationId,
  rationale: 'Promote verified build to staging',
})
```

`AtgNlipClient` correlates `requestId` on every response, validates response schemas strictly, parses any `atg.approvals` submessage into `result.approvals`, and caches `listTools()` responses for 5 minutes by default (`DEFAULT_TOOLS_CACHE_TTL_MS = 300_000`, configurable via `cacheTtlMs`). The cache refreshes automatically after TTL expiry, on `listTools(upstream, { refresh: true })`, on `invalidateToolsCache()`, or whenever an `invoke()` or `openNegotiation()` call fails.
