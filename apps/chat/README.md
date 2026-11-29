# Local ATG chat

Run a standalone Python chat client for Agent Tool Gateway (ATG). The browser shows assistant replies and each tool's arguments, result, and status. It keeps multi-turn history within a page and lets you switch between **MCP** (`/mcp`) and **NLIP** (`/nlip`, or an external NLIP agent server via `NLIP_AGENT_URL`). Switching protocol reloads the page into a fresh conversation pinned to that protocol. Every reload or navigation to chat starts a new, empty conversation and model history.

## Run the chat

1. Start ATG so its MCP and NLIP endpoints are reachable at `http://127.0.0.1:8787/mcp` and `http://127.0.0.1:8787/nlip` (see [docs/demo-quickstart.md](../../docs/demo-quickstart.md)). Plain chat can still run without tools.
2. Install the independent Python project (requires Python `>=3.11` and `uv`):

```sh
cd apps/chat
uv sync --locked
```

3. Set your OpenAI-compatible API credentials in the server shell (never enter keys into the browser chat):

```sh
export OPENAI_API_KEY="<your-api-key>"
export OPENAI_BASE_URL="<your-openai-compatible-base-url>"   # Optional if using OpenAI directly
export AGENT_MODEL="<your-model-name>"
# Optional alternate ATG endpoints (defaults shown):
# export MCP_URL="http://127.0.0.1:8787/mcp"
# export NLIP_URL="http://127.0.0.1:8787/nlip"
# Optional standalone general NLIP server:
# export NLIP_AGENT_URL="http://127.0.0.1:8797/nlip"
# Optional custom system prompt (default is empty):
# export CHAT_SYSTEM_PROMPT="Answer briefly."
uv run python chat.py
```

4. Open `http://127.0.0.1:8030` in your browser. The connection row verifies ATG without calling the model or requiring a model key. Use the **MCP | NLIP** switch in the header to test either downstream protocol.

To change the port, run `uv run python chat.py --port 8031`. The service binds only to loopback (`127.0.0.1`) and enforces local origin checks; do not expose it through a public reverse proxy.

## Recover from errors

- Use the **MCP | NLIP** switch in the header to change protocols. Switching immediately reloads the page into a new empty conversation (`?transport=mcp` or `?transport=nlip`).
- In **NLIP** mode, `listTools()` is cached for 5 minutes and automatically refreshes when a tool call fails, when the TTL expires, or when you click **Reconnect**.
- If the page reports **MCP unavailable** or **NLIP unavailable**, verify ATG is running on port 8787, restart chat if you changed environment variables, and click **Reconnect**.
- If it reports a missing model key, set `OPENAI_API_KEY` (and `OPENAI_BASE_URL` / `AGENT_MODEL` for an OpenAI-compatible provider) in the server shell and restart chat.
- If ATG denies a request with `not_executed`, the turn stops as **Blocked**. Inspect its reasons in the chat or ATG dashboard.
- `executed_result_withheld` means the tool ran but ATG withheld its result; `execution_unknown` means ATG could not confirm execution. Both stop as **Blocked** without retrying automatically.
- **Stop** cancels the request, not tool side effects. Check the workspace before retrying an interrupted write.

## Deterministic tests

```sh
uv run pytest -q
```

The tests start a local Streamable HTTP MCP fixture and inject a deterministic model without calling any external API. See [source attribution](NOTICE.md) and the [MIT license](LICENSE).
