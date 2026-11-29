# ATG security-extension architecture

## Downstream MCP and native NLIP frontends

ATG exposes two peer downstream interfaces over the same protocol-neutral `Registry` core:

- `/mcp` provides a stateless Streamable HTTP MCP adapter with `atg_*` control tools, schema-injected `operation_id`/`rationale` controls (with collision routing through `atg_invoke`), and `_meta["io.agent-tool-gateway/approvals"]` receipts.
- `/nlip` provides a stateless native NLIP remote tools interface (`version: 1`) using strict `structured/json` envelopes (`tools.list`, `tools.invoke`, `operation.*`, `negotiation.*`) and a separate `atg.approvals` submessage. Tools keep their untouched upstream schemas and are addressed by `(upstream, tool)`. The legacy `mcp.request` NLIP tunnel is removed.

Both frontends share the exact same metadata eligibility, `TaskOperations`, `Negotiations`, `subjectHash`, before-call and after-call security evaluation, and SQLite audit records. NLIP ingress allows only transport `conversation*` tokens as request submessages and rejects plain-text or ambiguous payloads; NLIP egress guards prevent bearer credentials from leaking outside initial issuance (`operation.begin` and `negotiation.open`). See [native NLIP remote tools](nlip-remote-tools.md).

## Policy belongs to registered servers

ATG's version 2 configuration registers external HTTP and NLIP security extensions. The security request protocol is also version 2. These version numbers describe separate contracts. The built-in System One extension runs in-process and is enabled by default. It uses the same extension decision path as registered servers, with D3 (`vllm-sr/d3-flash`) as its default decision model. The existing `model` option selects another compatible decision model without changing the extension identity.

Metadata checks control tool discovery. Before-call checks control execution and include immutable arguments. After-call checks control result delivery. Every extension matching the hook and original upstream/tool scope must approve. Built-in System One can sanitize a result before approval. An uncovered hook passes without protection.

Only the extension can issue an extension approval. Gateway conversation text, user assertions, and model prose do not confer authority. A separate trusted-local dashboard command can override an explicit metadata denial for one exact metadata and configuration binding. This never creates an extension approval or bypasses call and result checks.

## Model declarations are not authorization

`TaskOperations` owns immutable model-declared goals, separate public IDs and private 256-bit bearer credentials, fixed 15-minute expiry, and terminal closure. MCP has begin, status, and close tools but no approval tool. Stateless MCP and NLIP transports do not authenticate a user task. A rationale describes one step and cannot replace the goal. The deprecated `intension` call field is a rationale alias only.

Every call with matching before-call checks requires a live operation. Optional credentials on other calls are still validated. Invocation and negotiation captures bind the public operation identity, stored goal, provenance, and rationale. Expiry or closure during asynchronous authorization blocks dispatch. Tool schemas mark the credential required where the runtime requires it. Upstream control-field collisions require the nested invocation envelope.

Destructive hints remain tool metadata, not an independent authorization gate. With all checks disabled, even destructive tools execute without an operation or dashboard request. Hints do not prove that other tools are safe. Policies must cover side effects and malicious labeling. Metadata review and extension-specific human approval negotiations remain separate mechanisms.

A monotonic authorization epoch advances on every successful dashboard configuration save, including save-and-restore. It invalidates active operations, negotiations, and in-flight captures even before restart. Runtime configuration hashes alone cannot detect this sequence.

Operations retain at most 128 entries with a 4 MiB budget. Goals are limited to 4096 UTF-8 bytes. Terminal records are reclaimed under pressure, not on every request. Live operation credentials and a bounded cache of 1024 retired credentials are excluded from evidence and rejected inside content, including object keys. The cache does not turn retired values into authority. Restart drops all operation state.

## Calls end with their response

An ordinary call refreshes metadata, captures immutable arguments and the current tool record, checks all before-call extensions once, and executes only after approval. It checks all after-call extensions before releasing output and receipts.

A before-call denial leaves no pending execution. After-call denials and failures withhold the result. All matching after-call extensions run. Built-in System One may return a sanitized result after a successful final check. The tool has already executed. There is no resume API or retained output to release later. Upstream side effects cannot be reversed.

The handler executes upstream at most once. A second ordinary call is a separate operation and can execute again. Unknown upstream outcomes are never automatically retried. This is not exactly-once execution across client retries or crashes.

Metadata, upstream configuration, and policy fingerprints remain authorization boundaries. The gateway rechecks freshness immediately before execution and before result delivery. MCP does not provide an atomic metadata-version-and-call operation.

## Negotiation is an independent conversation

A client explicitly opens one bounded session for one matching before-call extension and one immutable operation. Opening, messaging, reading status, and approval cannot execute upstream.

The session stores immutable arguments, metadata and configuration bindings, a bounded transcript, an absolute expiry, and its state. A separate random 256-bit bearer credential controls MCP session operations. A public identifier supports safe summaries and read-only local history. SDK conversation IDs and peer tokens maintain transport continuity but are not grant credentials.

A session can await context, hold an approval, become attempted, close, expire, or fail. Approval means only that the session's extension issued a grant. Other extensions remain independent authorities.

The gateway uses transport-neutral session operations for HTTP and NLIP. NLIP uses the SDK's conversation handling. The HTTP human extension owns its own review queue. The gateway has no automatic LLM clarification loop and does not require an LLM to register an NLIP extension.

## Grants authorize one attempt

An approved negotiation creates an extension-owned grant bound to the credential and full immutable before-call subject. Subject hashing includes metadata, original upstream/tool identity, hook, arguments, public operation identity, stored goal, model-declared provenance, and rationale. It excludes supplemental context, request correlation IDs, and session transport details.

The client submits a new `atg_invoke` request with the actual discovered gateway tool name, original arguments, and a map of extension names to session credentials. The gateway validates every binding before starting remote authorization. Referenced credentials become attempted before asynchronous extension authorization begins, preventing concurrent reuse.

Each extension sees only its own credential. The extension validates and atomically consumes its grant. All other matching extensions still check the invocation. The new request uses fresh correlation IDs, so grants bind to the immutable subject rather than the old request ID.

Consumption is not a distributed transaction. If one extension consumes its grant and another denies, the tool does not execute and the first grant stays consumed. A lost authorization response also makes the attempt unusable. The gateway does not restore credentials or retry automatically.

## Built-in and external authority

System One supports both the built-in in-process path and a standalone HTTP or NLIP adapter for ordinary checks. It supports version-2 requests and rejects negotiation. Chat cannot override its rejection. External HTTP and NLIP security extensions can also be registered independently to enforce custom policies or human/agent negotiation workflows.

## Results and approval receipts

Only a successful result that passes every after-call extension publishes receipts in `_meta["io.agent-tool-gateway/approvals"]` and readable content. The gateway preserves original arguments, structured output, and unrelated upstream metadata. Upstream-forged approval metadata cannot become gateway authority. Withheld results publish no partial receipts.

Failure responses distinguish a known non-execution from an unknown execution outcome and a completed execution whose result was withheld. After execution, arbitrary denial prose stays hidden so an extension cannot leak withheld output through its explanation.

## Dashboard and retention

The dashboard manages extension registrations and optional backend settings. Live configuration edits apply immediately (only port changes require a restart). Removing optional backend settings does not require deleting NLIP registrations.

Session summaries contain no credential, arguments, transcript, or approval receipt data. The trusted local dashboard reads redacted chat history by public session ID. Clicking a session opens the conversation directly. This read-only projection contains summary fields and bounded history, never the bearer credential or invocation descriptor. The dashboard cannot create negotiations, send context, close sessions, or invoke tools. Those operations remain credential-bound MCP or NLIP operations.

Sessions, transcripts, grants, and conversations have count, byte, and lifetime bounds. Gateway restart clears session state. Closing or expiring a session disables local use immediately and attempts bounded remote cleanup. Extension-side expiry handles undelivered cleanup. Extension-owned resource leases remain independent.

SQLite retains inventory, reports, local description revisions, and safe bounded audit evidence, not pending executions. Result evidence is bounded and redacted and provides no execution resume path. Negotiation sessions retain arguments and bounded transcripts in memory. Clients, upstreams, and remote providers may retain transmitted data independently. The additive `description_revisions` table preserves existing databases without rewriting upstream metadata. A revision contains only replacement description text and its review bindings. Full original-metadata and security-configuration hashes bind approvals. Every refresh rechecks the complete effective candidate. Startup eligibility starts empty, so stored approvals cannot publish tools before revalidation.

Registry refreshes and description submissions share one operation queue. Submissions require the displayed metadata version. Versions include effective metadata, upstream configuration, and security configuration, so a new description invalidates earlier call and negotiation captures. Each server's reviewed records and revisions commit together. Missing tools can retain local revision text, but reappearance requires a matching original hash and fresh review.

## Persistent metadata-only overrides

The `metadata_overrides` table stores a per-tool generation and optional grant separately from detector review. Red detector reviews remain red. Each grant binds the complete original metadata, effective candidate, local revision identity, upstream configuration, and security configuration. The tool version includes the generation. Serialized grant commands refresh first. Grant and revoke commands reject stale versions. Revocation is local and does not depend on upstream availability. A description submission removes the old override before storing its new review.

Every refresh rechecks metadata. Explicit denials can publish under a matching grant. Provider, transport, and protocol failures cannot. Such failures suspend publication without erasing an otherwise matching grant. A changed binding permanently invalidates the grant. Removing or disabling the tool also invalidates it. Startup eligibility remains empty until refresh. Saving dashboard configuration invalidates existing overrides immediately, and the dashboard refuses new grants until restart.

Grant and revoke update the ledger and append an `override_audit` row in one SQLite transaction. Audit records persist independently of the rolling 200-event feed. Records include tool identity, hashes, grant identifier, and original denial references, not raw metadata, denial prose, arguments, or credentials. A crash before the derived inventory update cannot broaden access. The next refresh reconstructs inventory from the ledger and fresh checks.

The confirmation requires a separate warning step and exact `ALLOW METADATA` text. The API accepts only action, version, and confirmation. Revocation changes the authorization generation, invalidating in-flight captures and old dashboard requests. MCP clients may retain previously published metadata. Revocation controls future publication and calls, not client memory.

## Local trust boundary

The listener binds to `127.0.0.1`. Host validation rejects rebinding names. Browser mutations require same-origin JSON. Responses use no-store and restrictive security headers. Remote extension endpoints require HTTPS, while loopback HTTP is permitted.

The service trusts processes running as the same OS user. Dashboard mutations require exact request-origin equality with an accepted Host and JSON content type. These checks reject browser cross-origin requests, not local processes that forge headers. Models with unrestricted HTTP, shell, or an MCP HTTP proxy tool can reach management APIs unless separately restricted. Configuration management has the same trusted-operator assumption. The service is not a multi-user authorization system or execution sandbox. Stdio upstreams receive an environment allowlist plus explicit configuration. Keychain failures never silently fall back to plaintext.
