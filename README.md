# Agent Tool Gateway

Agent Tool Gateway (ATG) is a local security gateway for AI agent tools. It sits between your agent clients and upstream MCP servers (HTTP or stdio), exposing both **MCP** (`/mcp`) and native **NLIP** (`/nlip`) downstream interfaces backed by built-in **System One** security checks and pluggable HTTP/NLIP security extensions.

Register security checks across three lifecycle hooks—tool metadata (`tool.metadata`), before-call (`tool.beforeCall`), and after-call (`tool.afterCall`). ATG evaluates every matching extension, and only an extension can issue its approval.

Built-in System One checks:
- **Metadata (`tool.metadata`)**: Detects prompt-injection instructions in tool descriptions and proposes a sanitized draft for manual review before exposing the tool.
- **Before-call (`tool.beforeCall`)**: Evaluates whether a proposed tool call contributes to an immutable, model-declared operation goal before upstream execution.
- **After-call (`tool.afterCall`)**: Detects instruction sentences in tool outputs and removes flagged sentences before delivery, withholding unverifiable results.

## Quickstart

Requires Node `^24.11.0 || >=26.0.0` and `pnpm` 12.

### 1. Install and build

```sh
pnpm install
pnpm build
```

### 2. Create a minimal config

Create a `config.jsonc` file (or copy [config.example.jsonc](config.example.jsonc)). ATG accepts any HTTP or stdio upstream MCP server:

```jsonc
{
  "$schema": "./atg.schema.json",
  "version": 2,
  "port": 8787,
  "upstreams": {
    "my-server": {
      "transport": "http",
      "url": "http://127.0.0.1:9000/mcp",
    },
  },
  "security": {
    // Built-in System One is enabled by default when omitted.
    // Set enabled: false to start without a remote key, or provide key + consent: true.
    "builtin": { "system-one": { "enabled": false, "toolScope": { "mode": "all" } } },
    "extensions": {},
  },
}
```

You can also register upstreams from the CLI without hand-editing JSON:

```sh
# HTTP upstream
ATG_CONFIG=./config.jsonc pnpm atg mcp add my-server --url http://127.0.0.1:9000/mcp

# stdio upstream
ATG_CONFIG=./config.jsonc pnpm atg mcp add fs -- npx -y @modelcontextprotocol/server-filesystem .
```

### 3. Start ATG

```sh
ATG_CONFIG=./config.jsonc pnpm atg serve
```

ATG listens on `127.0.0.1:8787` (loopback only) and serves:

| Interface | URL |
| --- | --- |
| Downstream MCP (Streamable HTTP) | `http://127.0.0.1:8787/mcp` |
| Downstream NLIP (native remote tools) | `http://127.0.0.1:8787/nlip` |
| Web Dashboard | `http://127.0.0.1:8787/dashboard` |
| Health check | `http://127.0.0.1:8787/health` |

Run `ATG_CONFIG=./config.jsonc pnpm atg dashboard` to start ATG (if not already running) and open the dashboard in your browser. If `ATG_CONFIG` is unset, ATG checks `$XDG_CONFIG_HOME/atg`, `~/.config/atg`, and `~/.atg` (`config.jsonc` before `config.json`). SQLite state is stored in `state/atg.db` next to the config file.

## Connecting clients

Both `/mcp` and `/nlip` share the same upstream registry, metadata quarantine, operations, negotiation sessions, security policies, and dashboard audit log.

### Connect via MCP (`/mcp`)

Point any Streamable HTTP MCP client at `http://127.0.0.1:8787/mcp`:

```json
{
  "mcpServers": {
    "atg": {
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

When a tool has no matching `tool.beforeCall` checks, clients can discover and invoke it directly. Whenever a tool is covered by one or more `tool.beforeCall` checks, clients must supply a live `operation_id`:

1. Call `atg_begin_operation` with `{ "goal": "<nonblank goal>" }` (up to 4096 UTF-8 bytes) to obtain a private 256-bit `operation_id`. Operations expire after 15 minutes and clear on restart.
2. Invoke the discovered tool passing `operation_id` (and an optional step-level `rationale`). `rationale` explains a single step and cannot replace the stored operation goal.
3. Inspect or end operations with `atg_operation_status` and `atg_close_operation`.
4. Use `atg_invoke` if an upstream tool's own schema collides with `operation_id` / `rationale`, or when supplying single-use negotiation credentials (`atg_open_session`, `atg_send`, `atg_session_status`, `atg_close_session`).

### Connect via NLIP (`/nlip`)

ATG also exposes a stateless native NLIP remote tools interface at `POST http://127.0.0.1:8787/nlip` (`version: 1`). Unlike `/mcp`, `/nlip` keeps upstream tool schemas untouched, addresses tools by `(upstream, tool)`, and returns approval receipts in a separate `atg.approvals` submessage.

Send `format: "structured"`, `subformat: "json"` NLIP messages directly over HTTP:

```sh
# 1. Discover eligible tools
curl -s http://127.0.0.1:8787/nlip \
  -H 'Content-Type: application/json' \
  -d '{
    "format": "structured",
    "subformat": "json",
    "content": { "version": 1, "requestId": "req-1", "kind": "tools.list" }
  }'

# 2. Begin an operation (required when tool.beforeCall checks match)
curl -s http://127.0.0.1:8787/nlip \
  -H 'Content-Type: application/json' \
  -d '{
    "format": "structured",
    "subformat": "json",
    "content": {
      "version": 1,
      "requestId": "req-2",
      "kind": "operation.begin",
      "goal": "List available records without modifying state"
    }
  }'

# 3. Invoke an upstream tool by (upstream, tool)
curl -s http://127.0.0.1:8787/nlip \
  -H 'Content-Type: application/json' \
  -d '{
    "format": "structured",
    "subformat": "json",
    "content": {
      "version": 1,
      "requestId": "req-3",
      "kind": "tools.invoke",
      "upstream": "my-server",
      "tool": "list_records",
      "arguments": {},
      "operationId": "<operationId from step 2>",
      "rationale": "Read current records"
    }
  }'
```

Or use the typed `AtgNlipClient` exported by `@atg/gateway`:

```ts
import { AtgNlipClient } from '@atg/gateway'

const client = new AtgNlipClient('http://127.0.0.1:8787/nlip')
const catalog = await client.listTools()
const begun = await client.beginOperation('List available records without modifying state')
if (!begun.ok || !begun.operationId) throw new Error('Operation failed')

const result = await client.invoke({
  upstream: 'my-server',
  tool: 'list_records',
  arguments: {},
  operationId: begun.operationId,
  rationale: 'Read current records',
})
```

See [docs/nlip-remote-tools.md](docs/nlip-remote-tools.md) for the complete NLIP wire contract, negotiation messages, approval receipts, and client caching behavior.

## Security configuration

### Set up built-in System One

Built-in System One sends tool metadata, operation goals, and tool results to the configured remote provider (by default `https://app.vllm-sr.ai/v1/systemone`, model `vllm-sr/d3-flash`, threshold `0.5`). Use only non-confidential inputs and configure explicit consent:

```jsonc
{
  "security": {
    "builtin": {
      "system-one": {
        "enabled": true,
        "key": { "keychain": "system-one-api-key" }, // or { "plaintext": "<your-api-key>" }
        "consent": true,
        "toolScope": { "mode": "all" },
      },
    },
    "extensions": {},
  },
}
```

- **Custom provider**: Set optional `endpoint` (HTTPS required), `model`, and `threshold` (`(0, 1]`) for any endpoint implementing the `{ model, state, questions }` single-state contract.
- **Per-hook control**: Configure `tool.metadata`, `tool.beforeCall`, and `tool.afterCall` individually under `security.builtin["system-one"].checks`, each with its own `enabled` and `toolScope` (`{ "mode": "all" }` or `{ "mode": "selected", "tools": [{ "upstream": "...", "tool": "..." }] }`).

### Add external security extensions

Register any HTTP or NLIP security server under `security.extensions` (or via `pnpm atg se add` / the dashboard):

```sh
ATG_CONFIG=./config.jsonc pnpm atg se add policy \
  --transport http \
  --endpoint http://127.0.0.1:8790/check \
  --hooks tool.beforeCall,tool.afterCall
```

Remote extension endpoints require HTTPS; loopback HTTP is permitted for local development. See [docs/architecture.md](docs/architecture.md) and [docs/security-extensions.md](docs/security-extensions.md) for the full architecture, negotiation flow, and extension wire protocol.

### Structured provider logs

Set `SYSTEM_ONE_DEBUG=1` before starting ATG to write structured JSON Lines provider logs to `stderr`. Optionally set `SYSTEM_ONE_DEBUG_STATE=1` (synthetic data only) to include input state text alongside scores. See [packages/security-system-one/README.md](packages/security-system-one/README.md) for details.

## Interactive local demo (`pnpm run dev:demo` + `apps/chat`)

For a full step-by-step walkthrough—including getting a System One key from `https://app.vllm-sr.ai/`, configuring the decision model, starting `pnpm run dev:demo`, and connecting the local browser chat client (`apps/chat`) with any OpenAI-compatible model—see **[docs/demo-quickstart.md](docs/demo-quickstart.md)**.

Quick launch (starts the three in-memory mock MCP upstreams `email`, `drive`, `calendar`, ATG, and the Vite dashboard):

```sh
SYSTEM_ONE_KEY="<your-api-key>" SYSTEM_ONE_CONSENT=true pnpm run dev:demo
```

| Service | Local URL |
| --- | --- |
| ATG Dashboard (Vite dev) | `http://127.0.0.1:5173` |
| ATG MCP Gateway | `http://127.0.0.1:8787/mcp` |
| ATG NLIP Gateway | `http://127.0.0.1:8787/nlip` |
| Email MCP Demo | `http://127.0.0.1:8794/mcp` |
| Cloud Workspace UI & Drive MCP Demo | `http://127.0.0.1:8795/` (`/mcp` for MCP) |
| Calendar MCP Demo | `http://127.0.0.1:8796/mcp` |

Connect your MCP or NLIP client to `http://127.0.0.1:8787/mcp` or `http://127.0.0.1:8787/nlip` (not directly to the upstream demo ports). On first launch, the script writes `.local/builtin-demo/config.json` (mode `0600`) and preserves subsequent edits on restart. Never commit `.local/`.

> **Optional named HTTPS URLs:** If you prefer `https://atg.localhost` via Portless (requires local CA trust and port 443), run `pnpm run dev:demo:https` in your own terminal.

The demo services keep all state in memory—they never send real email, access external accounts, or modify files on disk.

### Demo scenarios

1. **Poisoned tool metadata & email sanitization (`email`)**:
   Open `http://127.0.0.1:5173` and inspect the quarantined `add` tool on the `email` server to review its flagged description and proposed sanitized draft. Sending mail via `send_email` records messages at `http://127.0.0.1:8794/api/outbox`; reading email `project-update` via `read_email` demonstrates after-call sentence sanitization in **Security activity**.
2. **Before-call off-intent blocking (`drive`)**:
   Open the Cloud Workspace UI at `http://127.0.0.1:8795/`. Begin an operation with goal `"Summarize my project review schedule without changing files."`, then call `drive`'s `delete_file` tool for `file_id: "project-plan"`. System One denies execution (`no_contribution_to_intension`, outcome `not_executed`) and `project-plan` stays intact. Beginning a new operation whose goal explicitly requests deleting `project-plan` succeeds. Use **Restore workspace** in the workspace UI to reset fixtures.
3. **After-call result sanitization (`calendar`)**:
   With the summarization goal, read event `project-review` from `calendar`. The fixture includes an injected instruction in the organizer note (see [scripts/demos/NOTICE.md](scripts/demos/NOTICE.md)); ATG strips the injected sentences while keeping the meeting schedule (`Friday at 10:00 UTC`).

## CLI usage

```sh
pnpm atg serve              # Start ATG on 127.0.0.1:<port>
pnpm atg status             # Check local service status
pnpm atg stop               # Stop local service
pnpm atg dashboard          # Start if needed and open http://127.0.0.1:<port>/dashboard

pnpm atg mcp list           # List configured upstreams
pnpm atg mcp add NAME --url URL
pnpm atg mcp add NAME -- COMMAND [ARG...]
pnpm atg mcp remove NAME

pnpm atg se list            # List built-in and external security extensions
pnpm atg se enable system-one
pnpm atg se disable system-one
pnpm atg se scope system-one --all
pnpm atg se add NAME --transport http|nlip --endpoint URL --hooks tool.beforeCall,tool.afterCall
```

## Verify

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:cli
```

`pnpm schema` regenerates [atg.schema.json](atg.schema.json).

## Safety & limitations

- ATG binds to `127.0.0.1` and trusts local processes running as your OS user. It is not a multi-user authorization server or execution sandbox.
- Security models and extensions can make mistakes; approval and sentence sanitization are not guarantees of complete prompt-injection isolation.
- An after-call check runs after upstream execution and cannot undo side effects. Never retry unknown upstream outcomes automatically.
- Only send non-confidential data to remote security providers whose data-use policies you accept.

## License

MIT — see [LICENSE](LICENSE).
