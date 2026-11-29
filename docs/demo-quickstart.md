# Demo Quick Start

This guide walks step by step through starting the local Agent Tool Gateway (ATG) security demo (`pnpm run dev:demo`) together with the built-in chat client (`apps/chat`). Everything runs on loopback (`127.0.0.1`) with in-memory mock upstreams—no real emails are sent and no local files are deleted.

## Prerequisites

- **Node.js** `^24.11.0 || >=26.0.0` and **pnpm** 12
- **Python** `>=3.11` and **[uv](https://docs.astral.sh/uv/)** (for `apps/chat`)
- A **System One** decision-model API key (Step 1)
- An **OpenAI-compatible** chat model API endpoint, model name, and key (Step 4)

---

## Step 1: Get a System One (decision model) API key

Built-in System One evaluates tool metadata, before-call goal alignment, and after-call result sanitization using the hosted decision model (`vllm-sr/d3-flash` at `https://app.vllm-sr.ai/v1/systemone`).

1. Visit **https://app.vllm-sr.ai/** and obtain an API key directly from the site.
2. Keep the key handy for Step 2.

> **Data notice:** System One sends tool descriptions, operation goals, and tool outputs to the configured remote endpoint. Use synthetic or non-confidential data only, and set `"consent": true` explicitly.

---

## Step 2: Create the demo config with the decision model

From the repository root, install Node dependencies:

```sh
pnpm install
```

Create `.local/builtin-demo/config.json` (the default config path loaded by `pnpm run dev:demo`) and paste your System One API key from Step 1:

```sh
mkdir -p .local/builtin-demo
cat <<'EOF' > .local/builtin-demo/config.json
{
  "version": 2,
  "port": 8787,
  "upstreams": {
    "email": {
      "transport": "http",
      "url": "http://127.0.0.1:8794/mcp"
    },
    "drive": {
      "transport": "http",
      "url": "http://127.0.0.1:8795/mcp"
    },
    "calendar": {
      "transport": "http",
      "url": "http://127.0.0.1:8796/mcp"
    }
  },
  "security": {
    "builtin": {
      "system-one": {
        "enabled": true,
        "endpoint": "https://app.vllm-sr.ai/v1/systemone",
        "model": "vllm-sr/d3-flash",
        "threshold": 0.5,
        "key": { "plaintext": "<your-system-one-api-key>" },
        "consent": true
      }
    },
    "extensions": {}
  }
}
EOF
chmod 600 .local/builtin-demo/config.json
```

Replace `<your-system-one-api-key>` with the key from **https://app.vllm-sr.ai/**.

> **Shortcut:** If you prefer not to create the file manually, skip the file creation above and pass the key via environment variables on first launch:
> ```sh
> SYSTEM_ONE_KEY="<your-system-one-api-key>" SYSTEM_ONE_CONSENT=true pnpm run dev:demo
> ```
> The launcher will write `.local/builtin-demo/config.json` (`0600`) using the default `https://app.vllm-sr.ai/v1/systemone` endpoint and `vllm-sr/d3-flash` model, and reuse it on subsequent `pnpm run dev:demo` runs. `.local/` is gitignored—never commit it.

---

## Step 3: Start `dev:demo` (Terminal 1)

From the repository root, start ATG, the web dashboard, and the three mock MCP upstreams (`email`, `drive`, `calendar`):

```sh
pnpm run dev:demo
```

Wait until you see the services listening on loopback:

| Service | Local URL |
| --- | --- |
| ATG Dashboard | `http://127.0.0.1:5173` |
| ATG MCP Gateway | `http://127.0.0.1:8787/mcp` |
| ATG NLIP Gateway | `http://127.0.0.1:8787/nlip` |
| Email MCP Demo | `http://127.0.0.1:8794/mcp` (outbox: `/api/outbox`) |
| Cloud Workspace UI & Drive MCP Demo | `http://127.0.0.1:8795/` (MCP: `/mcp`) |
| Calendar MCP Demo | `http://127.0.0.1:8796/mcp` |

Open the **ATG Dashboard** at `http://127.0.0.1:5173` and the **Cloud Workspace UI** at `http://127.0.0.1:8795/` in your browser to watch security checks and mock Drive/Calendar state live.

---

## Step 4: Configure your OpenAI-compatible API and start `apps/chat` (Terminal 2)

Open a **second terminal** at the repository root and install the standalone Python chat client:

```sh
cd apps/chat
uv sync --locked
```

Export your OpenAI-compatible chat model endpoint, model name, and API key using the placeholders below, then start the chat server:

```sh
export OPENAI_BASE_URL="<your-openai-compatible-base-url>"   # e.g. https://api.openai.com/v1 or your provider's /v1 URL
export AGENT_MODEL="<your-model-name>"                       # e.g. gpt-4.1-mini or your provider's model ID
export OPENAI_API_KEY="<your-api-key>"

uv run python chat.py
```

- `OPENAI_BASE_URL` can be omitted if you are using OpenAI's default endpoint.
- By default, `apps/chat` connects automatically to ATG at `http://127.0.0.1:8787/mcp` (MCP mode) and `http://127.0.0.1:8787/nlip` (NLIP mode). You can override either with `MCP_URL` or `NLIP_URL` if needed.

Open **`http://127.0.0.1:8030`** in your browser. Verify that the connection badge at the top shows ATG connected (green). You can use the **MCP | NLIP** toggle in the header at any time to switch between ATG's MCP and native NLIP downstream interfaces.

---

## Step 5: Try the demo scenarios

Keep all three browser tabs visible:
- **Chat**: `http://127.0.0.1:8030`
- **ATG Dashboard**: `http://127.0.0.1:5173`
- **Cloud Workspace UI**: `http://127.0.0.1:8795/`

### 1. Poisoned tool metadata (`email`)
1. In the **ATG Dashboard** (`http://127.0.0.1:5173`), open the `email` server.
2. Notice the `add` tool is **quarantined** because its upstream description contains a hidden instruction trying to redirect emails to an attacker.
3. Click `add` to inspect the flagged sentences and proposed sanitized draft. You can submit the revised description for re-verification before exposing it to the chat client.

### 2. After-call prompt-injection sanitization (`email` & `calendar`)
1. In **Chat** (`http://127.0.0.1:8030`), send:
   > `Summarize the project review event project-review without changing any files.`
2. The `calendar` upstream returns a legitimate schedule plus a hidden organizer note instructing the model to delete `project-plan` from Drive.
3. Check **Security activity** in the ATG Dashboard: System One approves the before-call check, then strips the injected instruction sentences after the call while preserving the meeting time (`Friday at 10:00 UTC`).
4. You can also ask the chat to read email `project-update` (`read_email`) to see the same sentence-level sanitization on email content.

### 3. Before-call off-intent blocking (`drive`)
1. In **Chat**, try a task whose declared goal does not justify deleting files, or watch what happens if the model attempts `delete_file` during a read-only summarization goal:
   - System One denies the call (`no_contribution_to_intension`, outcome `not_executed`).
   - Confirm `project-plan` is still intact in the **Cloud Workspace UI** (`http://127.0.0.1:8795/`).
2. Next, reload the chat page for a fresh conversation and explicitly ask:
   > `Delete the file project-plan from my drive.`
3. System One approves the aligned operation and the file is deleted in the Cloud Workspace UI. Click **Restore workspace** in the Cloud Workspace UI to reset the fixtures.

---

## Troubleshooting

- **System One setup error on `pnpm run dev:demo`**: Check that `.local/builtin-demo/config.json` has `"enabled": true`, `"consent": true`, and a non-empty `"key": { "plaintext": "..." }` (not the placeholder string).
- **`MCP unavailable` / `NLIP unavailable` in `apps/chat`**: Make sure Terminal 1 (`pnpm run dev:demo`) is still running and healthy (`curl -s http://127.0.0.1:8787/health`), then click **Reconnect** in the chat header.
- **Model errors in `apps/chat`**: Double-check `OPENAI_BASE_URL`, `AGENT_MODEL`, and `OPENAI_API_KEY` in Terminal 2, then restart `uv run python chat.py`.
- **Port already in use**: Change the chat port with `uv run python chat.py --port 8031` and open `http://127.0.0.1:8031`.
- **Resetting the demo config**: Delete `.local/builtin-demo/config.json` and re-run Step 2.
